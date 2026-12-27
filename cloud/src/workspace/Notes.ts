import { Context, DateTime, Effect, Layer, Schema } from "effect"
import * as N from "./Note.ts"
import { transact, WorkspaceStore } from "./WorkspaceStore.ts"
export { Snapshot } from "./Note.ts"

export class Notes extends Context.Service<
  Notes,
  {
    readonly capture: (input: N.Capture) => Effect.Effect<N.Note, N.NoteError>
    readonly get: (input: N.Get) => Effect.Effect<N.Note, N.NoteError>
    readonly list: (input: N.List) => Effect.Effect<N.Page, N.NoteError>
    readonly edit: (input: N.Edit) => Effect.Effect<N.Note, N.NoteError>
    readonly archive: (input: N.Target) => Effect.Effect<N.Note, N.NoteError>
    readonly restore: (input: N.Target) => Effect.Effect<N.Note, N.NoteError>
  }
>()("chad/cloud/workspace/Notes") {
  static readonly layer = Layer.effect(
    Notes,
    Effect.gen(function* () {
      const store = yield* WorkspaceStore
      const parse = <A>(schema: Schema.ConstraintDecoder<A>, input: unknown) =>
        Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(
          input,
        ).pipe(
          Effect.mapError(() => new N.NoteError({ reason: "invalid_input" })),
        )
      const find = (notes: ReadonlyArray<N.Note>, id: string) => {
        const note = notes.find((entry) => entry.id === id)
        return note === undefined
          ? Effect.fail(new N.NoteError({ reason: "not_found" }))
          : Effect.succeed(note)
      }
      const update = Effect.fnUntraced(function* (
        input: N.Target,
        change: (note: N.Note) => Effect.Effect<N.Note, N.NoteError>,
      ) {
        return yield* transact(
          store,
          Effect.fnUntraced(function* (state) {
            const note = yield* find(state.notes, input.id)
            if (note.revision !== input.expectedRevision)
              return yield* new N.NoteError({ reason: "conflict" })
            if (note.revision === Number.MAX_SAFE_INTEGER)
              return yield* new N.NoteError({ reason: "capacity" })
            const changed = yield* change(note)
            const updated = {
              ...changed,
              revision: note.revision + 1,
              updatedAt: DateTime.toEpochMillis(yield* DateTime.now),
            }
            return {
              value: updated,
              state: {
                ...state,
                notes: state.notes.map((entry) =>
                  entry.id === note.id ? updated : entry,
                ),
              },
            }
          }),
          store.readRows([], [input.id]),
        ).pipe(
          Effect.mapError((error) => new N.NoteError({ reason: error.reason })),
        )
      })
      const setState = (state: typeof N.State.Type) =>
        Effect.fnUntraced(function* (input: N.Target) {
          const parsed = yield* parse(N.Target, input)
          return yield* update(parsed, (note) =>
            note.state === state
              ? Effect.fail(new N.NoteError({ reason: "invalid_transition" }))
              : Effect.succeed({ ...note, state }),
          )
        })
      return Notes.of({
        capture: Effect.fn("Notes.capture")(function* (input) {
          const parsed = yield* parse(N.Capture, input)
          const { authoredBy, handoff, ...content } = parsed
          return yield* transact(
            store,
            Effect.fnUntraced(function* (state) {
              if (state.notes.some((note) => note.id === parsed.id))
                return yield* new N.NoteError({ reason: "conflict" })
              const now = DateTime.toEpochMillis(yield* DateTime.now)
              const note: N.Note = {
                ...content,
                state: "active",
                revision: 1,
                createdAt: now,
                updatedAt: now,
              }
              return {
                value: note,
                state: { ...state, notes: [...state.notes, note] },
              }
            }),
            store.readRows([], [parsed.id]),
            {
              kind: "note",
              id: parsed.id,
              metadata: {
                ...(authoredBy === undefined ? {} : { authoredBy }),
                ...(handoff === undefined ? {} : { handoff }),
              },
            },
          ).pipe(
            Effect.mapError(
              (error) => new N.NoteError({ reason: error.reason }),
            ),
          )
        }),
        get: Effect.fn("Notes.get")(function* (input) {
          const parsed = yield* parse(N.Get, input)
          const state = yield* store
            .readRows([], [parsed.id])
            .pipe(
              Effect.mapError(
                (error) => new N.NoteError({ reason: error.reason }),
              ),
            )
          return yield* find(state.notes, parsed.id)
        }),
        list: Effect.fn("Notes.list")(function* (input) {
          const parsed = yield* parse(N.List, input)
          const filterState = parsed.state ?? "active"
          const query = parsed.query?.toLowerCase()
          const revision = yield* store.revision.pipe(
            Effect.mapError(
              (error) => new N.NoteError({ reason: error.reason }),
            ),
          )
          const notes: N.Note[] = []
          let cursor = parsed.after
          while (notes.length <= parsed.limit) {
            const rows = yield* store
              .scanNotes(cursor, 100)
              .pipe(
                Effect.mapError(
                  (error) => new N.NoteError({ reason: error.reason }),
                ),
              )
            notes.push(
              ...rows.filter(
                (note) =>
                  (filterState === "all" || note.state === filterState) &&
                  (parsed.project === undefined ||
                    note.project === parsed.project) &&
                  (query === undefined ||
                    note.title.toLowerCase().includes(query) ||
                    note.body.toLowerCase().includes(query)),
              ),
            )
            if (rows.length < 100) break
            cursor = rows.at(-1)?.id
          }
          const current = yield* store.revision.pipe(
            Effect.mapError(
              (error) => new N.NoteError({ reason: error.reason }),
            ),
          )
          if (current !== revision)
            return yield* new N.NoteError({ reason: "conflict" })
          const page = notes.slice(0, parsed.limit)
          return {
            notes: page.map(N.summarize),
            next:
              notes.length > parsed.limit ? (page.at(-1)?.id ?? null) : null,
          }
        }),
        edit: Effect.fn("Notes.edit")(function* (input) {
          const parsed = yield* parse(N.Edit, input)
          return yield* update(parsed, (note) =>
            Effect.succeed({
              ...note,
              title: parsed.title,
              body: parsed.body,
              project: parsed.project,
            }),
          )
        }),
        archive: setState("archived"),
        restore: setState("active"),
      })
    }),
  )
}
