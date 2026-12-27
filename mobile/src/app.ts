import "effect-swiftui/runtime"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Command from "effect/ui/Command"
import * as UiSchema from "effect/ui/UiSchema"
import { component, start } from "effect-swiftui"
import {
  itemFromNote,
  link,
  newId,
  noteFromItem,
  parseCapture,
  remove,
  rename,
  reschedule,
  Slot,
  slots,
  slotTime,
  slotTitles,
  Store,
  toggleDone,
} from "./domain"
import { ReminderList, saveStore, StoreBridge } from "./native"
import { doneRows, noteRows, openRows } from "./rows"

const StoreJson = Schema.fromJsonString(Store)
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
  store: Store,
  loaded: Schema.Boolean,
  now: Schema.Number,
  tab: Schema.String,
  draft: Schema.String,
  slot: Slot,
  query: Schema.String,
  editing: Schema.NullOr(Schema.String),
  noteId: Schema.NullOr(Schema.String),
  error: Schema.String,
})

const Message = UiSchema.TaggedEnum({
  Loaded: { json: Schema.String },
  Saved: {},
  SaveFailed: { reason: Schema.String },
  PickedTab: { tab: Schema.String },
  Typed: { draft: Schema.String },
  PickedSlot: { slot: Slot },
  Captured: {},
  Listed: { action: Schema.String, id: Schema.String },
  Searched: { query: Schema.String },
  ClosedEditor: {},
  Renamed: { title: Schema.String },
  Rescheduled: { slot: Slot },
  OpenedNote: { itemId: Schema.String },
  Deleted: {},
  NewNote: {},
  ClosedNote: {},
  EditedNoteTitle: { title: Schema.String },
  EditedNoteBody: { body: Schema.String },
  RemindedFromNote: { slot: Slot },
  Linked: { itemId: Schema.String },
  Unlinked: { itemId: Schema.String },
  Toggled: { itemId: Schema.String },
})

type Model = typeof Model.Type

const persisted = (
  store: Store,
  patch: Partial<Model> = {},
): Partial<Model> => ({
  ...patch,
  store,
  now: Date.now(),
  error: "",
})

const save = (store: Store) => Save.make({ json: encodeStore(store) })

const touchNote = (
  store: Store,
  noteId: string,
  patch: { title?: string; body?: string },
): Store => ({
  ...store,
  notes: store.notes.map((note) =>
    note.id === noteId ? { ...note, ...patch, updatedAt: Date.now() } : note,
  ),
})

const listAction = (
  store: Store,
  action: string,
  id: string,
  now: number,
): Store => {
  switch (action) {
    case "done":
      return toggleDone(store, id, now)
    case "hour":
      return reschedule(store, id, now + 3_600_000)
    case "tonight":
    case "tomorrow":
      return reschedule(store, id, slotTime(action, now))
    default:
      return store
  }
}

const ChadMobile = component({
  name: "ChadMobile",
  model: Model,
  message: Message,
}).make({
  init: (): Model => ({
    store: { items: [], notes: [] },
    loaded: false,
    now: Date.now(),
    tab: "open",
    draft: "",
    slot: "next",
    query: "",
    editing: null,
    noteId: null,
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
        onSome: (store) => $.evolve({ store, loaded: true, now: Date.now() }),
      }),
    Saved: ($) => $.model,
    SaveFailed: ($, { reason }) => $.evolve({ error: `Not saved: ${reason}` }),
    PickedTab: ($, { tab }) => $.evolve({ tab, noteId: null, now: Date.now() }),
    Typed: ($, { draft }) => $.evolve({ draft }),
    PickedSlot: ($, { slot }) => $.evolve({ slot }),
    Captured: ($) => {
      const now = Date.now()
      const parsed = parseCapture($.model.draft, now)
      if (!$.model.loaded || !parsed.title) return $.model
      const item = {
        id: newId(now),
        title: parsed.title,
        due:
          parsed.due === undefined ? slotTime($.model.slot, now) : parsed.due,
        repeat: parsed.repeat,
        doneAt: null,
        createdAt: now,
        noteId: null,
      }
      const next = { ...$.model.store, items: [...$.model.store.items, item] }
      return $.evolve(persisted(next, { draft: "", slot: "next" })).run(
        save(next),
      )
    },
    Listed: ($, { action, id }) => {
      const now = Date.now()
      const { store } = $.model
      if (action === "open")
        return $.model.tab === "notes"
          ? $.evolve({ noteId: id })
          : $.evolve({ editing: id, now })
      if (action === "note") {
        const made = noteFromItem(store, id, now)
        if (!made) return $.model
        return $.evolve(
          persisted(made.store, { tab: "notes", noteId: made.noteId }),
        ).run(save(made.store))
      }
      const next = listAction(store, action, id, now)
      return $.evolve(persisted(next)).run(save(next))
    },
    Searched: ($, { query }) => $.evolve({ query }),
    ClosedEditor: ($) => $.evolve({ editing: null }),
    Renamed: ($, { title }) => {
      if ($.model.editing === null) return $.model
      const next = rename($.model.store, $.model.editing, title)
      return $.evolve(persisted(next)).run(save(next))
    },
    Rescheduled: ($, { slot }) => {
      if ($.model.editing === null) return $.model
      const next = reschedule(
        $.model.store,
        $.model.editing,
        slotTime(slot, Date.now()),
      )
      return $.evolve(persisted(next, { editing: null })).run(save(next))
    },
    OpenedNote: ($, { itemId }) => {
      const made = noteFromItem($.model.store, itemId, Date.now())
      if (!made) return $.model
      return $.evolve(
        persisted(made.store, {
          tab: "notes",
          noteId: made.noteId,
          editing: null,
        }),
      ).run(save(made.store))
    },
    Deleted: ($) => {
      if ($.model.editing === null) return $.model
      const next = remove($.model.store, $.model.editing)
      return $.evolve(persisted(next, { editing: null })).run(save(next))
    },
    NewNote: ($) => {
      if (!$.model.loaded) return $.model
      const id = newId(Date.now())
      const next = {
        ...$.model.store,
        notes: [
          { id, title: "", body: "", updatedAt: Date.now() },
          ...$.model.store.notes,
        ],
      }
      return $.evolve(persisted(next, { noteId: id })).run(save(next))
    },
    ClosedNote: ($) => $.evolve({ noteId: null }),
    EditedNoteTitle: ($, { title }) => {
      if ($.model.noteId === null) return $.model
      const next = touchNote($.model.store, $.model.noteId, { title })
      return $.evolve(persisted(next)).run(save(next))
    },
    EditedNoteBody: ($, { body }) => {
      if ($.model.noteId === null) return $.model
      const next = touchNote($.model.store, $.model.noteId, { body })
      return $.evolve(persisted(next)).run(save(next))
    },
    RemindedFromNote: ($, { slot }) => {
      if ($.model.noteId === null) return $.model
      const next = itemFromNote(
        $.model.store,
        $.model.noteId,
        slotTime(slot, Date.now()),
        Date.now(),
      )
      return $.evolve(persisted(next)).run(save(next))
    },
    Linked: ($, { itemId }) => {
      if ($.model.noteId === null) return $.model
      const next = link($.model.store, itemId, $.model.noteId)
      return $.evolve(persisted(next)).run(save(next))
    },
    Unlinked: ($, { itemId }) => {
      const next = link($.model.store, itemId, null)
      return $.evolve(persisted(next)).run(save(next))
    },
    Toggled: ($, { itemId }) => {
      const next = toggleDone($.model.store, itemId, Date.now())
      return $.evolve(persisted(next)).run(save(next))
    },
  },
  view: (h, model) => {
    const { store, tab, now } = model
    const editing = store.items.find((item) => item.id === model.editing)
    const note = store.notes.find((candidate) => candidate.id === model.noteId)

    const chips = (
      selected: Slot | null,
      choose: (slot: Slot) => typeof Message.Type,
    ) =>
      h.scroll
        .prop("axis", "horizontal")
        .prop("scrollIndicators", "never")
        .children(
          h.row.children(
            slots.map((slot) =>
              h.button
                .key(slot)
                .prop("title", slotTitles[slot])
                .prop(
                  "buttonStyle",
                  slot === selected ? "borderedProminent" : "bordered",
                )
                .prop("buttonBorderShape", "capsule")
                .on("press", choose(slot)),
            ),
          ),
        )

    const openPage = h.stack.key("open").children(
      ReminderList({ kind: "open", rows: openRows(store, now) }, (event) =>
        Message.Listed(event),
      ),
      h.stack.prop("style", { padding: 12 }).children(
        chips(model.slot, (slot) => Message.PickedSlot({ slot })),
        h.textField
          .prop("placeholder", "call mom fri 6pm")
          .prop("value", model.draft)
          .prop("textFieldStyle", "roundedBorder")
          .prop("submitLabel", "done")
          .prop("accessibilityLabel", "New reminder")
          .on("change", (draft) => Message.Typed({ draft }))
          .on("submit", () => Message.Captured()),
      ),
    )

    const donePage = h.stack.key("done").children(
      h.stack.prop("style", { padding: 12 }).children(
        h.textField
          .prop("placeholder", "Search what you've done")
          .prop("value", model.query)
          .prop("textFieldStyle", "roundedBorder")
          .on("change", (query) => Message.Searched({ query })),
      ),
      ReminderList(
        {
          kind: "done",
          rows: tab === "done" ? doneRows(store, model.query, now) : [],
        },
        (event) => Message.Listed(event),
      ),
    )

    const notesList = h.stack.key("notes-list").children(
      ReminderList({ kind: "notes", rows: noteRows(store) }, (event) =>
        Message.Listed(event),
      ),
      h.stack
        .prop("style", { padding: 12 })
        .children(
          h.button
            .prop("title", "New note")
            .prop("buttonStyle", "borderedProminent")
            .on("press", Message.NewNote()),
        ),
    )

    const noteEditor =
      note &&
      h.scroll.key("note-editor").children(
        h.stack.prop("style", { padding: 16 }).children(
          h.row.children(
            h.button.prop("title", "‹ Notes").on("press", Message.ClosedNote()),
            h.spacer,
          ),
          h.textField
            .prop("placeholder", "Title")
            .prop("value", note.title)
            .prop("textFieldStyle", "roundedBorder")
            .on("change", (title) => Message.EditedNoteTitle({ title })),
          h.untitledGroupBox.children(
            h.textEditor
              .prop("value", note.body)
              .prop("placeholder", "Write it down")
              .prop("accessibilityLabel", "Note body")
              .prop("style", { height: 220 })
              .on("change", (body) => Message.EditedNoteBody({ body })),
          ),
          h.label.prop("value", "Linked reminders").prop("bold", true),
          store.items
            .filter((item) => item.noteId === note.id)
            .map((item) =>
              h.row.key(item.id).children(
                h.button
                  .prop(
                    "title",
                    `${item.doneAt === null ? "○" : "✓"}  ${item.title}`,
                  )
                  .prop("buttonStyle", "plain")
                  .on("press", Message.Toggled({ itemId: item.id })),
                h.spacer,
                h.button
                  .prop("title", "Unlink")
                  .on("press", Message.Unlinked({ itemId: item.id })),
              ),
            ),
          h.label.prop("value", "Remind me about this"),
          chips(null, (slot) => Message.RemindedFromNote({ slot })),
          store.items.some(
            (item) => item.noteId === null && item.doneAt === null,
          ) && h.label.prop("value", "Link an open reminder"),
          store.items
            .filter((item) => item.noteId === null && item.doneAt === null)
            .slice(0, 10)
            .map((item) =>
              h.button
                .key(`link:${item.id}`)
                .prop("title", `+ ${item.title}`)
                .on("press", Message.Linked({ itemId: item.id })),
            ),
        ),
      )

    return h.zStack.children(
      StoreBridge({}, (event) => Message.Loaded(event)),
      h.stack.children(
        model.error !== "" && h.label.prop("value", model.error),
        h.tabView
          .prop("tabs", [
            { id: "open", title: "Now", systemImage: "bell.badge" },
            { id: "notes", title: "Notes", systemImage: "note.text" },
            { id: "done", title: "Done", systemImage: "checkmark.circle" },
          ])
          .prop("selection", tab)
          .on("select", (selected) => Message.PickedTab({ tab: selected }))
          .children(openPage, noteEditor || notesList, donePage),
      ),
      h.sheet
        .prop("isPresented", editing !== undefined)
        .prop("presentationDetents", ["medium"])
        .on("dismissed", Message.ClosedEditor())
        .children(
          editing &&
            h.stack.prop("style", { padding: 20 }).children(
              h.textField
                .prop("value", editing.title)
                .prop("textFieldStyle", "roundedBorder")
                .prop("accessibilityLabel", "Title")
                .on("change", (title) => Message.Renamed({ title })),
              chips(null, (slot) => Message.Rescheduled({ slot })),
              h.button
                .prop(
                  "title",
                  editing.noteId === null
                    ? "Turn into note"
                    : "Open linked note",
                )
                .prop("buttonStyle", "bordered")
                .on("press", Message.OpenedNote({ itemId: editing.id })),
              h.button
                .prop("title", "Delete")
                .prop("role", "destructive")
                .on("press", Message.Deleted()),
            ),
        ),
    )
  },
})

start(ChadMobile, {})
