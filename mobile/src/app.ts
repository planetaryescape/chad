import "effect-swiftui/runtime"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Command from "effect/ui/Command"
import * as UiSchema from "effect/ui/UiSchema"
import { component, start } from "effect-swiftui"
import * as Domain from "./domain"
import { Root, saveStore, StoreBridge } from "./native"
import { completedReminders, noteRows, openReminders } from "./view"

const StoreJson = Schema.fromJsonString(Domain.Store)
const decodeStore = Schema.decodeUnknownOption(StoreJson)
const encodeStore = Schema.encodeSync(StoreJson)

const Save = Command.make(
  "Save",
  { args: { json: Schema.String } },
  ({ json }) =>
    saveStore({ json }).pipe(
      Effect.match({
        onFailure: (error) => Message.SaveFailed({ reason: error.message }),
        onSuccess: () => Message.Saved(),
      }),
    ),
)

const Model = Schema.Struct({
  store: Domain.Store,
  loaded: Schema.Boolean,
  now: Schema.Number,
  error: Schema.String,
})
type Model = typeof Model.Type

const Snooze = Schema.Literals(["hour", "tonight", "tomorrow"])

const Message = UiSchema.TaggedEnum({
  Loaded: { json: Schema.String },
  Saved: {},
  SaveFailed: { reason: Schema.String },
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

const changed = (model: Model, store: Domain.Store) => ({
  next: { ...model, store, now: Date.now(), error: "" },
  save: Save.make({ json: encodeStore(store) }),
})

const ChadMobile = component({
  name: "ChadMobile",
  model: Model,
  message: Message,
}).make({
  init: (): Model => ({
    store: { items: [], notes: [] },
    loaded: false,
    now: Date.now(),
    error: "",
  }),
  update: {
    Loaded: ($, { json }) =>
      Option.match(decodeStore(json), {
        onNone: () =>
          $.evolve({
            error:
              "The saved data could not be read. Nothing will be overwritten.",
          }),
        onSome: (store) =>
          $.evolve({ store, loaded: true, now: Date.now(), error: "" }),
      }),
    Saved: ($) => $.model,
    SaveFailed: ($, { reason }) => $.evolve({ error: `Not saved: ${reason}` }),
    Add: ($, { id, title, slot }) => {
      if (!$.model.loaded) return $.model
      const { next, save } = changed(
        $.model,
        Domain.add($.model.store, id, title, slot, Date.now()),
      )
      return $.evolve(next).run(save)
    },
    Toggle: ($, { id }) => {
      const { next, save } = changed(
        $.model,
        Domain.toggleDone($.model.store, id, Date.now()),
      )
      return $.evolve(next).run(save)
    },
    Delete: ($, { id }) => {
      const { next, save } = changed($.model, Domain.remove($.model.store, id))
      return $.evolve(next).run(save)
    },
    Snooze: ($, { id, until }) => {
      const now = Date.now()
      const due =
        until === "hour" ? now + 3_600_000 : Domain.slotTime(until, now)
      const { next, save } = changed(
        $.model,
        Domain.reschedule($.model.store, id, due),
      )
      return $.evolve(next).run(save)
    },
    Rename: ($, { id, title }) => {
      const { next, save } = changed(
        $.model,
        Domain.rename($.model.store, id, title),
      )
      return $.evolve(next).run(save)
    },
    Update: ($, { id, title, due, repeat }) => {
      const store = Domain.update($.model.store, id, {
        title,
        due: due ?? null,
        repeat: repeat ?? null,
      })
      const { next, save } = changed($.model, store)
      return $.evolve(next).run(save)
    },
    NoteFromReminder: ($, { id, noteId }) => {
      const { next, save } = changed(
        $.model,
        Domain.noteFromItem($.model.store, id, noteId, Date.now()),
      )
      return $.evolve(next).run(save)
    },
    AddNote: ($, { id }) => {
      if (!$.model.loaded) return $.model
      const { next, save } = changed(
        $.model,
        Domain.addNote($.model.store, id, Date.now()),
      )
      return $.evolve(next).run(save)
    },
    EditNote: ($, { id, title, body }) => {
      const { next, save } = changed(
        $.model,
        Domain.editNote($.model.store, id, title, body, Date.now()),
      )
      return $.evolve(next).run(save)
    },
    DeleteNote: ($, { id }) => {
      const { next, save } = changed(
        $.model,
        Domain.removeNote($.model.store, id),
      )
      return $.evolve(next).run(save)
    },
    RemindFromNote: ($, { id, noteId, slot }) => {
      const { next, save } = changed(
        $.model,
        Domain.itemFromNote($.model.store, noteId, id, slot, Date.now()),
      )
      return $.evolve(next).run(save)
    },
    Link: ($, { id, noteId }) => {
      const { next, save } = changed(
        $.model,
        Domain.link($.model.store, id, noteId ?? null),
      )
      return $.evolve(next).run(save)
    },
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

start(ChadMobile, {})
