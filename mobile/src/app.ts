import "effect-swiftui/runtime"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Command from "effect/ui/Command"
import type { Update } from "effect/ui/Component"
import * as UiSchema from "effect/ui/UiSchema"
import { component, start } from "effect-swiftui"
import * as Domain from "./domain"
import { Root, acknowledgeCaptures, saveStore, StoreBridge } from "./native"
import type { SaveStoreInput } from "./native"
import { completedReminders, noteRows, openReminders } from "./view"

const StoreJson = Schema.fromJsonString(Domain.Store)
const decodeStore = Schema.decodeUnknownOption(StoreJson)
const encodeStore = Schema.encodeSync(StoreJson)

const Save = Command.make(
  "Save",
  { args: { json: Schema.String, saveId: Schema.Number }, mode: "queue" },
  Effect.fn("Mobile.save")(({ json, saveId }: SaveStoreInput) =>
    saveStore({ json, saveId }).pipe(
      Effect.flatMap((saved) =>
        saved.captureIds.length === 0
          ? Effect.succeed(Message.Saved({ saveId: saved.saveId }))
          : acknowledgeCaptures({ ids: saved.captureIds }).pipe(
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
          Message.SaveFailed({ saveId, reason: error.message }),
        onSuccess: (message) => message,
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
})
type Model = typeof Model.Type

const Snooze = Schema.Literals(["hour", "tonight", "tomorrow"])

export const Message = UiSchema.TaggedEnum({
  Loaded: { json: Schema.String },
  Saved: { saveId: Schema.Number },
  SaveFailed: { saveId: Schema.Number, reason: Schema.String },
  CaptureAckFailed: { saveId: Schema.Number, reason: Schema.String },
  Add: { id: Schema.String, title: Schema.String, slot: Domain.Slot },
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
  EditNote: { id: Schema.String, title: Schema.String, body: Schema.String },
  DeleteNote: { id: Schema.String },
  RemindFromNote: {
    id: Schema.String,
    noteId: Schema.String,
    slot: Domain.Slot,
  },
  Link: { id: Schema.String, noteId: Schema.optionalKey(Schema.String) },
})

const changed = (model: Model, store: Domain.Store) => {
  const saveId = model.saveSeq + 1
  return {
    next: { ...model, store, now: Date.now(), error: "", saveSeq: saveId },
    save: Save.make({ json: encodeStore(store), saveId }),
  }
}

type UpdateContext = Update<Model, typeof Message.Type, never, {}>

const commit = ($: UpdateContext, store: Domain.Store) => {
  if (!$.model.loaded) return $.model
  const { next, save } = changed($.model, store)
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
        error: saveId === $.model.saveSeq ? "" : $.model.error,
      }),
    SaveFailed: ($, { saveId, reason }) =>
      saveId === $.model.saveSeq
        ? $.evolve({ error: `Not saved: ${reason}` })
        : $.model,
    CaptureAckFailed: ($, { saveId, reason }) =>
      $.evolve({
        savedSeq: Math.max($.model.savedSeq, saveId),
        error: `Saved, but the capture inbox could not be cleared: ${reason}`,
      }),
    Add: ($, { id, title, slot }) =>
      commit($, Domain.add($.model.store, id, title, slot, Date.now())),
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
    EditNote: ($, { id, title, body }) =>
      commit($, Domain.editNote($.model.store, id, title, body, Date.now())),
    DeleteNote: ($, { id }) => commit($, Domain.removeNote($.model.store, id)),
    RemindFromNote: ($, { id, noteId, slot }) =>
      commit(
        $,
        Domain.itemFromNote($.model.store, noteId, id, slot, Date.now()),
      ),
    Link: ($, { id, noteId }) =>
      commit($, Domain.link($.model.store, id, noteId ?? null)),
  },
  view: (h, { store, now, error, loaded }) =>
    h.zStack.children(
      StoreBridge({}, (event) => Message.Loaded(event)),
      Root<typeof Message.Type>()(
        {
          reminders: openReminders(store, now),
          completed: completedReminders(store, now),
          notes: noteRows(store, now),
          error,
          loaded,
        },
        (message) => message,
      ),
    ),
})

if (typeof Bun === "undefined") start(ChadMobile, {})
