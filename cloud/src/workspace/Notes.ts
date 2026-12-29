import { Context, DateTime, Effect, Layer, Schema } from "effect"
import * as N from "./Note.ts"
import { transact, WorkspaceStore } from "./WorkspaceStore.ts"
export { Snapshot } from "./Note.ts"

/** Builds a new active note, failing with conflict when its ID is taken. */
export const addNote = Effect.fnUntraced(function* (
  notes: ReadonlyArray<N.Note>,
  content: Omit<N.Capture, "authoredBy" | "handoff">,
  now: number,
) {
  if (notes.some((note) => note.id === content.id))
    return yield* new N.NoteError({ reason: "conflict" })
  return {
    ...content,
    state: "active",
    revision: 1,
    createdAt: now,
    updatedAt: now,
  } satisfies N.Note
})

/** Applies one revision-guarded change; the rules every note writer shares. */
export const changeNote = Effect.fnUntraced(function* (
  notes: ReadonlyArray<N.Note>,
  change: N.Change,
  now: number,
) {
  const note = notes.find((entry) => entry.id === change.id)
  if (note === undefined) return yield* new N.NoteError({ reason: "not_found" })
  if (note.revision !== change.expectedRevision)
    return yield* new N.NoteError({ reason: "conflict" })
  if (note.revision === Number.MAX_SAFE_INTEGER)
    return yield* new N.NoteError({ reason: "capacity" })
  const state = change._tag === "Archive" ? "archived" : "active"
  if (change._tag !== "Edit" && note.state === state)
    return yield* new N.NoteError({ reason: "invalid_transition" })
  const updated: N.Note = {
    ...note,
    ...(change._tag === "Edit"
      ? { title: change.title, body: change.body, project: change.project }
      : { state }),
    revision: note.revision + 1,
    updatedAt: now,
  }
  return {
    note: updated,
    notes: notes.map((entry) => (entry.id === note.id ? updated : entry)),
  }
})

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
      const update = Effect.fnUntraced(function* (change: N.Change) {
        return yield* transact(
          store,
          Effect.fnUntraced(function* (state) {
            const { note, notes } = yield* changeNote(
              state.notes,
              change,
              DateTime.toEpochMillis(yield* DateTime.now),
            )
            return { value: note, state: { ...state, notes } }
          }),
          store.readRows([], [change.id]),
        ).pipe(
          Effect.mapError((error) => new N.NoteError({ reason: error.reason })),
        )
      })
      const setState = (tag: "Archive" | "Restore") =>
        Effect.fnUntraced(function* (input: N.Target) {
          const parsed = yield* parse(N.Target, input)
          return yield* update({ ...parsed, _tag: tag })
        })
      return Notes.of({
        capture: Effect.fn("Notes.capture")(function* (input) {
          const parsed = yield* parse(N.Capture, input)
          const { authoredBy, handoff, ...content } = parsed
          return yield* transact(
            store,
            Effect.fnUntraced(function* (state) {
              const note = yield* addNote(
                state.notes,
                content,
                DateTime.toEpochMillis(yield* DateTime.now),
              )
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
          const note = state.notes.find((entry) => entry.id === parsed.id)
          if (note === undefined)
            return yield* new N.NoteError({ reason: "not_found" })
          return note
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
          return yield* update({ ...parsed, _tag: "Edit" })
        }),
        archive: setState("Archive"),
        restore: setState("Restore"),
      })
    }),
  )
}
