import "effect-swiftui/runtime"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Command from "effect/ui/Command"
import type { Update } from "effect/ui/Component"
import * as UiSchema from "effect/ui/UiSchema"
import { component, start } from "effect-swiftui"
import * as Domain from "./domain"
import {
  Root,
  acknowledgeCaptures,
  readStore,
  saveStore,
  StoreBridge,
} from "./native"
import type { SaveStoreInput } from "./native"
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

const Model = Schema.Struct({
  store: Domain.Store,
  loaded: Schema.Boolean,
  now: Schema.Number,
  error: Schema.String,
  saveSeq: Schema.Number,
  savedSeq: Schema.Number,
  pendingSaves: Schema.Array(
    Schema.Struct({ id: Schema.Number, voice: Schema.Boolean }),
  ),
  saveFailed: Schema.Boolean,
  failedNonVoice: Schema.Boolean,
  reloadingVoice: Schema.Boolean,
  captureRetry: Schema.Number,
})
type Model = typeof Model.Type

const Snooze = Schema.Literals(["hour", "tonight", "tomorrow"])

export const Message = UiSchema.TaggedEnum({
  Loaded: { json: Schema.String },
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
    }),
  }
}

type UpdateContext = Update<Model, typeof Message.Type, never, {}>

const commit = (
  $: UpdateContext,
  store: Domain.Store,
  voice?: Domain.VoiceReference,
) => {
  if (!$.model.loaded) return $.model
  const { next, save } = changed($.model, store, voice)
  return $.evolve(next).run(save)
}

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
    saveSeq: 0,
    savedSeq: 0,
    pendingSaves: [],
    saveFailed: false,
    failedNonVoice: false,
    reloadingVoice: false,
    captureRetry: 0,
  }),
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
        onSome: (store) =>
          $.evolve({ store, loaded: true, now: Date.now(), error: "" }),
      })
    },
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
      commit($, Domain.add($.model.store, id, title, slot, Date.now())),
    VoiceReminder: ($, { id, title, slot }) =>
      commit(
        $,
        Domain.captureReminder($.model.store, id, title, slot, Date.now()),
        { id, kind: "reminder" },
      ),
    Toggle: ($, { id }) =>
      commit($, Domain.toggleDone($.model.store, id, Date.now())),
    Delete: ($, { id }) => commit($, Domain.remove($.model.store, id)),
    Snooze: ($, { id, until }) => {
      const now = Date.now()
      const due =
        until === "hour" ? now + 3_600_000 : Domain.slotTime(until, now)
      return commit($, Domain.reschedule($.model.store, id, due))
    },
    Rename: ($, { id, title }) =>
      commit($, Domain.rename($.model.store, id, title)),
    Update: ($, { id, title, due, repeat }) =>
      commit(
        $,
        Domain.update($.model.store, id, {
          title,
          due: due ?? null,
          repeat: repeat ?? null,
        }),
      ),
    NoteFromReminder: ($, { id, noteId }) =>
      commit($, Domain.noteFromItem($.model.store, id, noteId, Date.now())),
    AddNote: ($, { id }) =>
      commit($, Domain.addNote($.model.store, id, Date.now())),
    CaptureNote: ($, { id, title, body }) =>
      commit(
        $,
        Domain.captureNote($.model.store, id, title, body, Date.now()),
        { id, kind: "note" },
      ),
    AppendVoiceNote: ($, { id, noteId, expectedTitle, expectedBody, body }) => {
      if (!$.model.loaded) return $.model
      const result = Domain.appendVoiceNote(
        $.model.store,
        { id, noteId, expectedTitle, expectedBody, text: body },
        Date.now(),
      )
      return commit($, result.store, { id, kind: "append" })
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
      return commit(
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
      return commit($, Domain.removeNote($.model.store, id))
    },
    RemindFromNote: ($, { id, noteId, slot }) =>
      commit(
        $,
        Domain.itemFromNote($.model.store, noteId, id, slot, Date.now()),
      ),
    Link: ($, { id, noteId }) =>
      commit($, Domain.link($.model.store, id, noteId ?? null)),
  },
  view: (
    h,
    {
      store,
      now,
      error,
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
          error,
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
