import {
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  Schema,
  Semaphore,
} from "effect"
import { KeyValueStore } from "effect/persistence"
import { PluginContext } from "../../Plugin.ts"
import * as Note from "./Note.ts"

export const Snapshot = Schema.Struct({
  version: Schema.Literal(1),
  notes: Schema.Array(Note.Note).check(Schema.isMaxLength(500)),
})
const parse = <A>(schema: Schema.ConstraintDecoder<A>, input: unknown) =>
  Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(input).pipe(
    Effect.mapError(() => new Note.NoteError({ reason: "invalid_input" })),
  )

export class Notes extends Context.Service<
  Notes,
  {
    readonly capture: (
      input: Note.Capture,
    ) => Effect.Effect<Note.Note, Note.NoteError>
    readonly get: (input: Note.Get) => Effect.Effect<Note.Note, Note.NoteError>
    readonly list: (
      input: Note.List,
    ) => Effect.Effect<Note.Page, Note.NoteError>
    readonly edit: (
      input: Note.Edit,
    ) => Effect.Effect<Note.Note, Note.NoteError>
    readonly archive: (
      input: Note.Target,
    ) => Effect.Effect<Note.Note, Note.NoteError>
    readonly restore: (
      input: Note.Target,
    ) => Effect.Effect<Note.Note, Note.NoteError>
  }
>()("chad/plugins/todos/Notes") {
  static readonly layer = Layer.effect(
    Notes,
    Effect.gen(function* () {
      const { store } = yield* PluginContext
      const snapshots = KeyValueStore.toSchemaStore(store, Snapshot)
      const lock = yield* Semaphore.make(1)
      const locked = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Semaphore.withPermit(lock, effect)
      const read = Effect.gen(function* () {
        const saved = yield* snapshots.get("notes.workspace").pipe(
          Effect.mapError(
            (error) =>
              new Note.NoteError({
                reason:
                  error._tag === "SchemaError" ? "corrupt_store" : "storage",
              }),
          ),
        )
        const notes = Option.isSome(saved) ? saved.value.notes : []
        if (new Set(notes.map((note) => note.id)).size !== notes.length) {
          return yield* new Note.NoteError({ reason: "corrupt_store" })
        }
        return notes
      })
      const save = (notes: ReadonlyArray<Note.Note>) =>
        snapshots
          .set("notes.workspace", { version: 1, notes })
          .pipe(
            Effect.mapError(() => new Note.NoteError({ reason: "storage" })),
          )
      const find = (notes: ReadonlyArray<Note.Note>, id: string) => {
        const note = notes.find((entry) => entry.id === id)
        return note === undefined
          ? Effect.fail(new Note.NoteError({ reason: "not_found" }))
          : Effect.succeed(note)
      }
      const update = Effect.fnUntraced(function* (
        input: Note.Target,
        change: (note: Note.Note) => Effect.Effect<Note.Note, Note.NoteError>,
      ) {
        const notes = yield* read
        const note = yield* find(notes, input.id)
        if (note.revision !== input.expectedRevision) {
          return yield* new Note.NoteError({ reason: "conflict" })
        }
        if (note.revision === Number.MAX_SAFE_INTEGER) {
          return yield* new Note.NoteError({ reason: "capacity" })
        }
        const changed = yield* change(note)
        const updated = {
          ...changed,
          revision: note.revision + 1,
          updatedAt: DateTime.toEpochMillis(yield* DateTime.now),
        }
        yield* save(
          notes.map((entry) => (entry.id === note.id ? updated : entry)),
        )
        return updated
      })
      const setState = (state: typeof Note.State.Type) =>
        Effect.fnUntraced(function* (input: Note.Target) {
          const parsed = yield* parse(Note.Target, input)
          return yield* update(parsed, (note) =>
            note.state === state
              ? Effect.fail(
                  new Note.NoteError({ reason: "invalid_transition" }),
                )
              : Effect.succeed({ ...note, state }),
          )
        }, locked)
      return Notes.of({
        capture: Effect.fn("Notes.capture")(function* (input: Note.Capture) {
          const parsed = yield* parse(Note.Capture, input)
          const notes = yield* read
          if (notes.some((note) => note.id === parsed.id)) {
            return yield* new Note.NoteError({ reason: "conflict" })
          }
          if (notes.length >= 500) {
            return yield* new Note.NoteError({ reason: "capacity" })
          }
          const now = DateTime.toEpochMillis(yield* DateTime.now)
          const note: Note.Note = {
            ...parsed,
            state: "active",
            revision: 1,
            createdAt: now,
            updatedAt: now,
          }
          yield* save([...notes, note])
          return note
        }, locked),
        get: Effect.fn("Notes.get")(function* (input: Note.Get) {
          const parsed = yield* parse(Note.Get, input)
          return yield* find(yield* read, parsed.id)
        }, locked),
        list: Effect.fn("Notes.list")(function* (input: Note.List) {
          const parsed = yield* parse(Note.List, input)
          const state = parsed.state ?? "active"
          const query = parsed.query?.toLowerCase()
          const notes = (yield* read)
            .filter(
              (note) =>
                (state === "all" || note.state === state) &&
                (parsed.project === undefined ||
                  note.project === parsed.project) &&
                (parsed.after === undefined || note.id > parsed.after) &&
                (query === undefined ||
                  note.title.toLowerCase().includes(query) ||
                  note.body.toLowerCase().includes(query)),
            )
            .sort((a, b) => {
              if (a.id === b.id) return 0
              return a.id < b.id ? -1 : 1
            })
          const page = notes.slice(0, parsed.limit)
          return {
            notes: page.map(Note.summarize),
            next:
              notes.length > parsed.limit
                ? (page[page.length - 1]?.id ?? null)
                : null,
          }
        }, locked),
        edit: Effect.fn("Notes.edit")(function* (input: Note.Edit) {
          const parsed = yield* parse(Note.Edit, input)
          return yield* update(parsed, (note) =>
            Effect.succeed({
              ...note,
              title: parsed.title,
              body: parsed.body,
              project: parsed.project,
            }),
          )
        }, locked),
        archive: setState("archived"),
        restore: setState("active"),
      })
    }),
  )
}
