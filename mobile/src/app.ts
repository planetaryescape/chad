import "effect-swiftui/runtime"
import "./globals"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as Command from "effect/ui/Command"
import type { Update } from "effect/ui/Component"
import * as Subscription from "effect/ui/Subscription"
import * as UiSchema from "effect/ui/UiSchema"
import { component, start } from "effect-swiftui"
import { Note, Task } from "./contract"
import * as Domain from "./domain"
import {
  Root,
  acknowledgeCaptures,
  readStore,
  saveStore,
  StoreBridge,
} from "./native"
import type { SaveStoreInput } from "./native"
import * as Replica from "./replica"
import * as Sync from "./sync"
import { completedReminders, noteRows, openReminders } from "./view"

const StoreJson = Schema.fromJsonString(Domain.Store)
const decodeStore = Schema.decodeUnknownOption(StoreJson)
const encodeStore = Schema.encodeSync(StoreJson)

const Save = Command.make(
  "Save",
  {
    args: {
      json: Schema.String,
      expectedJson: Schema.String,
      saveId: Schema.Number,
      voice: Schema.optionalKey(Domain.VoiceReference),
      recovery: Schema.optionalKey(Domain.Store),
    },
    mode: "queue",
  },
  Effect.fn("Mobile.save")((input: SaveStoreInput) =>
    saveStore(input).pipe(
      Effect.flatMap((saved) =>
        saved.captures.length === 0
          ? Effect.succeed(Message.Saved({ saveId: saved.saveId }))
          : acknowledgeCaptures({ captures: saved.captures }).pipe(
              Effect.match({
                onFailure: (error) =>
                  Message.CaptureAckFailed({
                    saveId: saved.saveId,
                    reason: error.message,
                  }),
                onSuccess: () => Message.Saved({ saveId: saved.saveId }),
              }),
            ),
      ),
      Effect.match({
        onFailure: (error) =>
          Message.SaveFailed({ saveId: input.saveId, reason: error.message }),
        onSuccess: (message) => message,
      }),
    ),
  ),
)

const ReloadVoice = Command.make(
  "ReloadVoice",
  { args: { saveId: Schema.Number } },
  Effect.fn("Mobile.reloadVoice")(({ saveId }: { readonly saveId: number }) =>
    readStore().pipe(
      Effect.match({
        onFailure: () => Message.VoiceReloadFailed({ saveId }),
        onSuccess: ({ json }) => Message.VoiceReloaded({ saveId, json }),
      }),
    ),
  ),
)

const LoadAccount = Command.make(
  "LoadAccount",
  {},
  Effect.fn("Mobile.loadAccount")(() =>
    Sync.account.pipe(Effect.map((clientId) => Message.Account({ clientId }))),
  ),
)

const Enqueue = Command.make(
  "Enqueue",
  { args: { commands: Schema.Array(Replica.Command) }, mode: "queue" },
  Effect.fn("Mobile.enqueue")(
    ({ commands }: { readonly commands: ReadonlyArray<Replica.Command> }) =>
      Sync.enqueue(commands).pipe(
        Effect.match({
          onFailure: () => Message.SyncFailed(),
          onSuccess: () => Message.Enqueued(),
        }),
      ),
  ),
)

const Synced = Schema.Struct({
  tasks: Schema.Array(Task),
  notes: Schema.Array(Note),
})

const Model = Schema.Struct({
  store: Domain.Store,
  loaded: Schema.Boolean,
  now: Schema.Number,
  error: Schema.String,
  syncStatus: Schema.String,
  saveSeq: Schema.Number,
  savedSeq: Schema.Number,
  pendingSaves: Schema.Array(
    Schema.Struct({ id: Schema.Number, voice: Schema.Boolean }),
  ),
  saveFailed: Schema.Boolean,
  failedNonVoice: Schema.Boolean,
  reloadingVoice: Schema.Boolean,
  captureRetry: Schema.Number,
  /** The signed-in Workspace client; undefined until asked, null when signed out. */
  account: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** The synced lists, once the phone has them from its cache or the cloud. */
  sync: Schema.NullOr(Synced),
})
type Model = typeof Model.Type

const Snooze = Schema.Literals(["hour", "tonight", "tomorrow"])

export const Message = UiSchema.TaggedEnum({
  Loaded: { json: Schema.String },
  Account: { clientId: Schema.NullOr(Schema.String) },
  Synced: {
    ...Synced.fields,
    rejected: Schema.Number,
    offline: Schema.Boolean,
    recoveryCopies: Schema.optionalKey(Schema.Number),
  },
  Enqueued: {},
  SyncFailed: {},
  Saved: { saveId: Schema.Number },
  SaveFailed: { saveId: Schema.Number, reason: Schema.String },
  CaptureAckFailed: { saveId: Schema.Number, reason: Schema.String },
  ReloadVoice: {},
  VoiceReloaded: { saveId: Schema.Number, json: Schema.String },
  VoiceReloadFailed: { saveId: Schema.Number },
  Add: { id: Schema.String, title: Schema.String, slot: Domain.Slot },
  VoiceReminder: { id: Schema.String, title: Schema.String, slot: Domain.Slot },
  Toggle: { id: Schema.String },
  Delete: { id: Schema.String },
  Snooze: { id: Schema.String, until: Snooze },
  Rename: { id: Schema.String, title: Schema.String },
  Update: {
    id: Schema.String,
    title: Schema.String,
    due: Schema.optionalKey(Schema.Number),
    repeat: Schema.optionalKey(Domain.Repeat),
  },
  NoteFromReminder: { id: Schema.String, noteId: Schema.String },
  AddNote: { id: Schema.String },
  CaptureNote: { id: Schema.String, title: Schema.String, body: Schema.String },
  AppendVoiceNote: {
    id: Schema.String,
    noteId: Schema.String,
    expectedTitle: Schema.String,
    expectedBody: Schema.String,
    body: Schema.String,
  },
  EditNote: {
    id: Schema.String,
    title: Schema.String,
    body: Schema.String,
    expectedTitle: Schema.optionalKey(Schema.String),
    expectedBody: Schema.optionalKey(Schema.String),
  },
  DeleteNote: {
    id: Schema.String,
    onlyIfEmpty: Schema.optionalKey(Schema.Boolean),
  },
  RemindFromNote: {
    id: Schema.String,
    noteId: Schema.String,
    slot: Domain.Slot,
  },
  Link: { id: Schema.String, noteId: Schema.optionalKey(Schema.String) },
})

const changed = (
  model: Model,
  store: Domain.Store,
  voice?: Domain.VoiceReference,
  recovery?: Domain.Store,
) => {
  const saveId = model.saveSeq + 1
  return {
    next: {
      ...model,
      store,
      now: Date.now(),
      error: "",
      saveSeq: saveId,
      pendingSaves: [
        ...model.pendingSaves,
        { id: saveId, voice: voice !== undefined },
      ],
    },
    save: Save.make({
      json: encodeStore(store),
      expectedJson: encodeStore(model.store),
      saveId,
      ...(voice === undefined ? {} : { voice }),
      ...(recovery === undefined ? {} : { recovery }),
    }),
  }
}

type UpdateContext = Update<Model, typeof Message.Type, never, {}>

/**
 * Saves a local change and sends it: the planned commands carry it to the
 * cloud, and the next synced view confirms or corrects it.
 */
const commit = (
  $: UpdateContext,
  store: Domain.Store,
  voice?: Domain.VoiceReference,
  base?: Domain.Store,
) => {
  if (!$.model.loaded) return $.model
  const plan =
    $.model.sync === null
      ? { commands: [], tooLong: [] }
      : Replica.plan($.model.sync.tasks, $.model.sync.notes, store, base)
  if (plan.tooLong.length > 0)
    return $.evolve({
      error: "Not saved: notes sync up to 16,000 characters.",
    })
  const { next, save } = changed($.model, store, voice)
  const evolved = $.evolve(next).run(save)
  return plan.commands.length === 0
    ? evolved
    : evolved.run(Enqueue.make({ commands: plan.commands }))
}
type Next = ReturnType<UpdateContext["evolve"]>
const runAll = (
  next: Next,
  commands: ReadonlyArray<Command.Command<typeof Message.Type>>,
) => commands.reduce((current: Next, command) => current.run(command), next)

/**
 * Writes the synced lists into the phone's store: `current` is what
 * store.json holds now, and `local`, when given, has phone changes to send
 * first, which are planned against the synced lists.
 */
const reconcile = (
  $: UpdateContext,
  patch: Partial<Model>,
  sync: typeof Synced.Type | null,
  current: Domain.Store,
  local: Domain.Store | undefined,
  commands: ReadonlyArray<Command.Command<typeof Message.Type>> = [],
) => {
  const model: Model = { ...$.model, ...patch, store: current }
  if (sync === null) return runAll($.evolve(model), commands)
  const plan =
    local === undefined
      ? []
      : Replica.plan(sync.tasks, sync.notes, local).commands
  const sends = plan.length === 0 ? [] : [Enqueue.make({ commands: plan })]
  const store = Replica.project(sync.tasks, sync.notes, current)
  if (encodeStore(store) === encodeStore(current))
    return runAll($.evolve(model), [...commands, ...sends])
  const { next, save } = changed(model, store, undefined, current)
  return runAll($.evolve(next), [...commands, ...sends, save])
}

const edit = (
  $: UpdateContext,
  store: Domain.Store,
  voice?: Domain.VoiceReference,
) => commit($, store, voice, $.model.store)

export const ChadMobile = component({
  name: "ChadMobile",
  model: Model,
  message: Message,
}).make({
  init: (): Model => ({
    store: { items: [], notes: [] },
    loaded: false,
    now: Date.now(),
    error: "",
    syncStatus: "",
    saveSeq: 0,
    savedSeq: 0,
    pendingSaves: [],
    saveFailed: false,
    failedNonVoice: false,
    reloadingVoice: false,
    captureRetry: 0,
    sync: null,
  }),
  subscriptions: ($) =>
    typeof $.model.account === "string"
      ? [
          Subscription.make("sync", $.model.account, (actorId) =>
            Sync.connect(actorId).pipe(
              Stream.map((view) => Message.Synced(view)),
              // Sync never takes the app down: the phone keeps working
              // locally, reports the problem and reconnects.
              Stream.catchCause(() =>
                Stream.concat(
                  Stream.make(Message.SyncFailed()),
                  Stream.fail("retry" as const),
                ),
              ),
              Stream.retry(Schedule.spaced(Sync.pollMillis * 2)),
              Stream.catchCause(() => Stream.empty),
            ),
          ),
        ]
      : [],
  update: {
    Loaded: ($, { json }) => {
      if ($.model.savedSeq !== $.model.saveSeq) return $.model
      return Option.match(decodeStore(json), {
        onNone: () =>
          $.evolve({
            loaded: false,
            error:
              "The saved data could not be read. Changes are blocked. Nothing will be overwritten.",
          }),
        // Swift changes store.json while the app is closed, such as a
        // lock-screen Done; those changes sync like any other.
        onSome: (file) =>
          reconcile(
            $,
            { loaded: true, now: Date.now(), error: "" },
            $.model.sync,
            file,
            file,
            // Signing in or out in Settings reloads the store, so the
            // account is read again each time.
            [LoadAccount.make()],
          ),
      })
    },
    Account: ($, { clientId }) =>
      clientId === ($.model.account ?? null) && $.model.account !== undefined
        ? $.model
        : $.evolve({ account: clientId, sync: null }),
    Synced: ($, { tasks, notes, rejected, offline, recoveryCopies }) => {
      const status = []
      if (offline)
        status.push(
          "Offline or sync interrupted: showing the last available view.",
        )
      if (recoveryCopies !== undefined && recoveryCopies > 0)
        status.push(
          "Local recovery copies are available in Settings → Sync → Export Recovery Copies. Some may already be synced; review before reapplying.",
        )
      const patch = {
        sync: { tasks, notes },
        syncStatus: status.join(" "),
        ...(rejected > 0 && {
          error:
            "Some changes did not sync. Their commands are saved in local recovery. Cloud versions are shown; refused new items stay on this phone. Export from Settings → Sync.",
        }),
      }
      if (!$.model.loaded) return $.evolve(patch)
      // The first view sends what changed on the phone before sync ran.
      return reconcile(
        $,
        patch,
        { tasks, notes },
        $.model.store,
        $.model.sync === null ? $.model.store : undefined,
      )
    },
    Enqueued: ($) => $.model,
    SyncFailed: ($) =>
      $.evolve({
        syncStatus:
          "Sync is not working right now. Check save errors; queued changes and recovery copies remain on this phone.",
      }),
    Saved: ($, { saveId }) =>
      $.evolve({
        savedSeq: Math.max($.model.savedSeq, saveId),
        pendingSaves: $.model.pendingSaves.filter((save) => save.id !== saveId),
        saveFailed: false,
        failedNonVoice: false,
        error: saveId === $.model.saveSeq ? "" : $.model.error,
      }),
    SaveFailed: ($, { saveId, reason }) => {
      const failed = $.model.pendingSaves.find((save) => save.id === saveId)
      if (failed === undefined) return $.model
      return $.evolve({
        pendingSaves: $.model.pendingSaves.filter((save) => save.id !== saveId),
        saveFailed: true,
        failedNonVoice: $.model.failedNonVoice || !failed.voice,
        error: `Not saved: ${reason}`,
      })
    },
    CaptureAckFailed: ($, { saveId, reason }) =>
      $.evolve({
        savedSeq: Math.max($.model.savedSeq, saveId),
        pendingSaves: $.model.pendingSaves.filter((save) => save.id !== saveId),
        saveFailed: false,
        failedNonVoice: false,
        error: `Saved, but the capture inbox could not be cleared: ${reason}`,
      }),
    ReloadVoice: ($) => {
      if (
        !$.model.saveFailed ||
        $.model.failedNonVoice ||
        $.model.pendingSaves.length > 0 ||
        $.model.reloadingVoice
      )
        return $.model
      return $.evolve({ reloadingVoice: true }).run(
        ReloadVoice.make({ saveId: $.model.saveSeq }),
      )
    },
    VoiceReloaded: ($, { saveId, json }) => {
      if (
        !$.model.reloadingVoice ||
        saveId !== $.model.saveSeq ||
        !$.model.saveFailed ||
        $.model.failedNonVoice ||
        $.model.pendingSaves.length > 0
      )
        return $.evolve({ reloadingVoice: false })
      return Option.match(decodeStore(json), {
        onNone: () =>
          $.evolve({
            reloadingVoice: false,
            error: "Saved data could not be read. The voice draft is kept.",
          }),
        onSome: (store) =>
          $.evolve({
            store,
            loaded: true,
            savedSeq: saveId,
            saveFailed: false,
            reloadingVoice: false,
            captureRetry: $.model.captureRetry + 1,
            error: "",
          }),
      })
    },
    VoiceReloadFailed: ($, { saveId }) =>
      saveId === $.model.saveSeq
        ? $.evolve({
            reloadingVoice: false,
            error: "Saved data could not be read. The voice draft is kept.",
          })
        : $.evolve({ reloadingVoice: false }),
    Add: ($, { id, title, slot }) =>
      edit($, Domain.add($.model.store, id, title, slot, Date.now())),
    VoiceReminder: ($, { id, title, slot }) =>
      edit(
        $,
        Domain.captureReminder($.model.store, id, title, slot, Date.now()),
        { id, kind: "reminder" },
      ),
    Toggle: ($, { id }) =>
      edit($, Domain.toggleDone($.model.store, id, Date.now())),
    Delete: ($, { id }) => edit($, Domain.remove($.model.store, id)),
    Snooze: ($, { id, until }) => {
      const now = Date.now()
      const due =
        until === "hour" ? now + 3_600_000 : Domain.slotTime(until, now)
      return edit($, Domain.reschedule($.model.store, id, due))
    },
    Rename: ($, { id, title }) =>
      edit($, Domain.rename($.model.store, id, title)),
    Update: ($, { id, title, due, repeat }) =>
      edit(
        $,
        Domain.update($.model.store, id, {
          title,
          due: due ?? null,
          repeat: repeat ?? null,
        }),
      ),
    NoteFromReminder: ($, { id, noteId }) =>
      edit($, Domain.noteFromItem($.model.store, id, noteId, Date.now())),
    AddNote: ($, { id }) =>
      edit($, Domain.addNote($.model.store, id, Date.now())),
    CaptureNote: ($, { id, title, body }) =>
      edit($, Domain.captureNote($.model.store, id, title, body, Date.now()), {
        id,
        kind: "note",
      }),
    AppendVoiceNote: ($, { id, noteId, expectedTitle, expectedBody, body }) => {
      if (!$.model.loaded) return $.model
      const result = Domain.appendVoiceNote(
        $.model.store,
        { id, noteId, expectedTitle, expectedBody, text: body },
        Date.now(),
      )
      return edit($, result.store, { id, kind: "append" })
    },
    EditNote: ($, { id, title, body, expectedTitle, expectedBody }) => {
      const current = $.model.store.notes.find((note) => note.id === id)
      if (
        (expectedTitle !== undefined || expectedBody !== undefined) &&
        (current === undefined ||
          current.title !== expectedTitle ||
          current.body !== expectedBody)
      )
        return $.evolve({
          error: "Note changed or was deleted. Your edits were not saved.",
        })
      return edit(
        $,
        Domain.editNote($.model.store, id, title, body, Date.now()),
      )
    },
    DeleteNote: ($, { id, onlyIfEmpty }) => {
      if (onlyIfEmpty === true) {
        const note = $.model.store.notes.find((entry) => entry.id === id)
        if (note === undefined || note.title !== "" || note.body !== "")
          return $.model
      }
      return edit($, Domain.removeNote($.model.store, id))
    },
    RemindFromNote: ($, { id, noteId, slot }) =>
      edit($, Domain.itemFromNote($.model.store, noteId, id, slot, Date.now())),
    Link: ($, { id, noteId }) =>
      edit($, Domain.link($.model.store, id, noteId ?? null)),
  },
  view: (
    h,
    {
      store,
      now,
      error,
      syncStatus,
      loaded,
      saveFailed,
      failedNonVoice,
      pendingSaves,
      reloadingVoice,
      captureRetry,
    },
  ) =>
    h.zStack.children(
      StoreBridge({}, (event) => Message.Loaded(event)),
      Root<typeof Message.Type>()(
        {
          reminders: openReminders(store, now),
          completed: completedReminders(store, now),
          notes: noteRows(store, now),
          error: [error, syncStatus].filter((text) => text !== "").join("\n"),
          loaded,
          canReloadVoice:
            saveFailed &&
            !failedNonVoice &&
            pendingSaves.length === 0 &&
            !reloadingVoice,
          captureRetry,
        },
        (message) => message,
      ),
    ),
})

if (typeof Bun === "undefined") start(ChadMobile, {})
