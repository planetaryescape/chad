import { Context, DateTime, Effect, Layer, Schema } from "effect"
import * as T from "./TodoModel.ts"
import { transact, WorkspaceStore } from "./WorkspaceStore.ts"
export * from "./TodoModel.ts"

/** Applies triage changes to `tasks`; the rules every task writer shares. */
export const applyChanges = Effect.fnUntraced(function* (
  tasks: ReadonlyArray<T.Todo>,
  changes: ReadonlyArray<T.Change>,
  now: number,
) {
  const updated = new Map<string, T.Todo>()
  for (const change of changes) {
    const task = tasks.find((entry) => entry.id === change.id)
    if (task === undefined)
      return yield* new T.TodoError({ reason: "not_found" })
    if (task.revision !== change.expectedRevision)
      return yield* new T.TodoError({ reason: "conflict" })
    const closed = task.status === "done" || task.status === "cancelled"
    if (closed !== (change._tag === "Reopen"))
      return yield* new T.TodoError({ reason: "invalid_transition" })
    if (task.revision === Number.MAX_SAFE_INTEGER)
      return yield* new T.TodoError({ reason: "capacity" })
    const base = {
      ...task,
      revision: task.revision + 1,
      updatedAt: now,
    }
    switch (change._tag) {
      case "Edit":
        updated.set(task.id, {
          ...base,
          title: change.title,
          description: change.description,
          project: change.project,
          priority: change.priority,
          due: change.due === undefined ? task.due : change.due,
          repeat: change.repeat === undefined ? task.repeat : change.repeat,
        })
        break
      case "SetStatus":
        updated.set(task.id, { ...base, status: change.status })
        break
      case "Complete":
        updated.set(task.id, { ...base, status: "done" })
        break
      case "Cancel":
        updated.set(task.id, { ...base, status: "cancelled" })
        break
      case "Reopen":
        updated.set(task.id, { ...base, status: "todo" })
        break
    }
  }
  return {
    updated: [...updated.values()],
    tasks: tasks.map((task) => updated.get(task.id) ?? task),
  }
})

/** Builds a new task, failing with conflict when its ID is taken. */
export const addTask = Effect.fnUntraced(function* (
  tasks: ReadonlyArray<T.Todo>,
  content: Omit<T.Capture, "authoredBy" | "handoff">,
  now: number,
) {
  if (tasks.some((task) => task.id === content.id))
    return yield* new T.TodoError({ reason: "conflict" })
  const { sources, due, repeat, ...rest } = content
  return {
    ...rest,
    due: due ?? null,
    repeat: repeat ?? null,
    sources: sources ?? [],
    status: "todo",
    revision: 1,
    createdAt: now,
    updatedAt: now,
  } satisfies T.Todo
})

export class Todos extends Context.Service<
  Todos,
  {
    readonly capture: (input: T.Capture) => Effect.Effect<T.Todo, T.TodoError>
    readonly list: (input: T.List) => Effect.Effect<T.Page, T.TodoError>
    readonly edit: (input: T.Edit) => Effect.Effect<T.Todo, T.TodoError>
    readonly setStatus: (
      input: T.SetStatus,
    ) => Effect.Effect<T.Todo, T.TodoError>
    readonly complete: (input: T.Target) => Effect.Effect<T.Todo, T.TodoError>
    readonly cancel: (input: T.Target) => Effect.Effect<T.Todo, T.TodoError>
    readonly reopen: (input: T.Target) => Effect.Effect<T.Todo, T.TodoError>
    readonly triage: (
      input: T.Triage,
    ) => Effect.Effect<ReadonlyArray<T.Todo>, T.TodoError>
  }
>()("chad/cloud/workspace/Todos") {
  static readonly layer = Layer.effect(
    Todos,
    Effect.gen(function* () {
      const store = yield* WorkspaceStore
      const parse = <A>(schema: Schema.ConstraintDecoder<A>, input: unknown) =>
        Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(
          input,
        ).pipe(
          Effect.mapError(() => new T.TodoError({ reason: "invalid_input" })),
        )
      const triage = Effect.fn("Todos.triage")(function* (input: T.Triage) {
        const parsed = yield* parse(T.Triage, input)
        if (
          new Set(parsed.changes.map((change) => change.id)).size !==
          parsed.changes.length
        )
          return yield* new T.TodoError({ reason: "invalid_input" })
        return yield* transact(
          store,
          Effect.fnUntraced(function* (state) {
            const now = DateTime.toEpochMillis(yield* DateTime.now)
            const { updated, tasks } = yield* applyChanges(
              state.tasks,
              parsed.changes,
              now,
            )
            return { value: updated, state: { ...state, tasks } }
          }),
          store.readRows(
            parsed.changes.map((change) => change.id),
            [],
          ),
        ).pipe(
          Effect.mapError((error) => new T.TodoError({ reason: error.reason })),
        )
      })
      const one = Effect.fnUntraced(function* (change: T.Change) {
        const [task] = yield* triage({ changes: [change] })
        if (task === undefined)
          return yield* new T.TodoError({ reason: "corrupt_store" })
        return task
      })
      return Todos.of({
        capture: Effect.fn("Todos.capture")(function* (input) {
          const parsed = yield* parse(T.Capture, input)
          const { authoredBy, handoff, ...content } = parsed
          return yield* transact(
            store,
            Effect.fnUntraced(function* (state) {
              const task = yield* addTask(
                state.tasks,
                content,
                DateTime.toEpochMillis(yield* DateTime.now),
              )
              return {
                value: task,
                state: { ...state, tasks: [...state.tasks, task] },
              }
            }),
            store.readRows([parsed.id], []),
            {
              kind: "task",
              id: parsed.id,
              metadata: {
                ...(authoredBy === undefined ? {} : { authoredBy }),
                ...(handoff === undefined ? {} : { handoff }),
              },
            },
          ).pipe(
            Effect.mapError(
              (error) => new T.TodoError({ reason: error.reason }),
            ),
          )
        }),
        list: Effect.fn("Todos.list")(function* (input) {
          const parsed = yield* parse(T.List, input)
          const scope = parsed.state ?? "all"
          const query = parsed.query?.toLowerCase()
          const revision = yield* store.revision.pipe(
            Effect.mapError(
              (error) => new T.TodoError({ reason: error.reason }),
            ),
          )
          const tasks: T.Todo[] = []
          let cursor = parsed.after
          while (tasks.length <= parsed.limit) {
            const rows = yield* store
              .scanTasks(cursor, 100)
              .pipe(
                Effect.mapError(
                  (error) => new T.TodoError({ reason: error.reason }),
                ),
              )
            tasks.push(
              ...rows.filter((task) => {
                const closed =
                  task.status === "done" || task.status === "cancelled"
                if (scope === "open" && closed) return false
                if (scope === "closed" && !closed) return false
                if (
                  parsed.status !== undefined &&
                  task.status !== parsed.status
                )
                  return false
                if (
                  parsed.project !== undefined &&
                  task.project !== parsed.project
                )
                  return false
                if (
                  query !== undefined &&
                  ![
                    task.id,
                    task.title,
                    task.description,
                    task.project ?? "",
                    ...task.sources.map((source) => source.excerpt),
                  ].some((value) => value.toLowerCase().includes(query))
                ) {
                  return false
                }
                return true
              }),
            )
            if (rows.length < 100) break
            cursor = rows.at(-1)?.id
          }
          const current = yield* store.revision.pipe(
            Effect.mapError(
              (error) => new T.TodoError({ reason: error.reason }),
            ),
          )
          if (current !== revision)
            return yield* new T.TodoError({ reason: "conflict" })
          const page = tasks.slice(0, parsed.limit)
          return {
            tasks: page,
            next:
              tasks.length > parsed.limit ? (page.at(-1)?.id ?? null) : null,
          }
        }),
        edit: (input) => one({ ...input, _tag: "Edit" }),
        setStatus: (input) => one({ ...input, _tag: "SetStatus" }),
        complete: (input) => one({ ...input, _tag: "Complete" }),
        cancel: (input) => one({ ...input, _tag: "Cancel" }),
        reopen: (input) => one({ ...input, _tag: "Reopen" }),
        triage,
      })
    }),
  )
}
