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

export const Identifier = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/),
)
const Title = Schema.String.check(
  Schema.isBetweenLength(1, 300),
  Schema.isTrimmed(),
)
const Text = Schema.String.check(Schema.isMaxLength(16000))
const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const Timestamp = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Priority = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 }))
export const OpenStatus = Schema.Literals(["todo", "in_progress", "waiting"])
export const Status = Schema.Literals([
  "todo",
  "in_progress",
  "waiting",
  "done",
  "cancelled",
])

export const Source = Schema.Struct({
  kind: Identifier,
  externalId: Schema.String.check(Schema.isBetweenLength(1, 512)),
  uri: Schema.NullOr(Schema.String.check(Schema.isMaxLength(2048))),
  excerpt: Schema.String.check(Schema.isMaxLength(2000)),
  attachmentIds: Schema.Array(Identifier).check(Schema.isMaxLength(20)),
})

const content = {
  title: Title,
  description: Text,
  project: Schema.NullOr(Identifier),
  priority: Priority,
}

export const Todo = Schema.Struct({
  id: Identifier,
  ...content,
  status: Status,
  revision: Revision,
  createdAt: Timestamp,
  updatedAt: Timestamp,
  sources: Schema.Array(Source).check(Schema.isMaxLength(10)),
})
export type Todo = typeof Todo.Type

export const Capture = Schema.Struct({
  id: Identifier.annotate({
    description: "A new stable task ID. Never reuse an existing ID.",
  }),
  ...content,
  sources: Schema.optionalKey(Todo.fields.sources),
})
export type Capture = typeof Capture.Type

const target = {
  id: Identifier,
  expectedRevision: Revision,
}
export const Edit = Schema.Struct({ ...target, ...content })
export type Edit = typeof Edit.Type
export const Target = Schema.Struct(target)
export type Target = typeof Target.Type
export const SetStatus = Schema.Struct({ ...target, status: OpenStatus })
export type SetStatus = typeof SetStatus.Type
export const Change = Schema.TaggedUnion({
  Edit: { ...target, ...content },
  SetStatus: { ...target, status: OpenStatus },
  Complete: target,
  Cancel: target,
})
export type Change = typeof Change.Type
export const Triage = Schema.Struct({
  changes: Schema.Array(Change).check(Schema.isBetweenLength(1, 100)),
})
export type Triage = typeof Triage.Type
export const ListState = Schema.Literals(["open", "closed", "all"])
export const List = Schema.Struct({
  query: Schema.optionalKey(
    Schema.String.check(Schema.isBetweenLength(1, 200), Schema.isTrimmed()),
  ),
  status: Schema.optionalKey(Status),
  state: Schema.optionalKey(ListState),
  project: Schema.optionalKey(Identifier),
  after: Schema.optionalKey(Identifier),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
})
export type List = typeof List.Type
export const Page = Schema.Struct({
  tasks: Schema.Array(Todo),
  next: Schema.NullOr(Identifier),
})
export type Page = typeof Page.Type

export class TodoError extends Schema.TaggedError<TodoError>()("TodoError", {
  reason: Schema.Literals([
    "invalid_input",
    "not_found",
    "conflict",
    "invalid_transition",
    "capacity",
    "storage",
    "corrupt_store",
  ]),
}) {}

export const Snapshot = Schema.Struct({
  version: Schema.Literal(1),
  tasks: Schema.Array(Todo).check(Schema.isMaxLength(500)),
})

export class Todos extends Context.Service<
  Todos,
  {
    readonly capture: (input: Capture) => Effect.Effect<Todo, TodoError>
    readonly list: (input: List) => Effect.Effect<Page, TodoError>
    readonly edit: (input: Edit) => Effect.Effect<Todo, TodoError>
    readonly setStatus: (input: SetStatus) => Effect.Effect<Todo, TodoError>
    readonly complete: (input: Target) => Effect.Effect<Todo, TodoError>
    readonly cancel: (input: Target) => Effect.Effect<Todo, TodoError>
    readonly triage: (
      input: Triage,
    ) => Effect.Effect<ReadonlyArray<Todo>, TodoError>
  }
>()("chad/plugins/todos/Todos") {
  static readonly layer = Layer.effect(
    Todos,
    Effect.gen(function* () {
      const { store } = yield* PluginContext
      const snapshots = KeyValueStore.toSchemaStore(store, Snapshot)
      const lock = yield* Semaphore.make(1)
      const locked = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Semaphore.withPermit(lock, effect)
      const read = Effect.gen(function* () {
        const saved = yield* snapshots.get("workspace").pipe(
          Effect.mapError(
            (error) =>
              new TodoError({
                reason:
                  error._tag === "SchemaError" ? "corrupt_store" : "storage",
              }),
          ),
        )
        const tasks = Option.isSome(saved) ? saved.value.tasks : []
        if (new Set(tasks.map((task) => task.id)).size !== tasks.length) {
          return yield* new TodoError({ reason: "corrupt_store" })
        }
        return tasks
      })
      const save = (tasks: ReadonlyArray<Todo>) =>
        snapshots
          .set("workspace", { version: 1, tasks })
          .pipe(Effect.mapError(() => new TodoError({ reason: "storage" })))
      const triage = Effect.fn("Todos.triage")(function* (input: Triage) {
        const parsed = yield* Schema.decodeEffect(Triage, {
          onExcessProperty: "error",
        })(input).pipe(
          Effect.mapError(() => new TodoError({ reason: "invalid_input" })),
        )
        if (
          new Set(parsed.changes.map((change) => change.id)).size !==
          parsed.changes.length
        ) {
          return yield* new TodoError({ reason: "invalid_input" })
        }
        const tasks = yield* read
        const now = DateTime.toEpochMillis(yield* DateTime.now)
        const updated = new Map<string, Todo>()
        for (const change of parsed.changes) {
          const task = tasks.find((entry) => entry.id === change.id)
          if (task === undefined) {
            return yield* new TodoError({ reason: "not_found" })
          }
          if (task.revision !== change.expectedRevision) {
            return yield* new TodoError({ reason: "conflict" })
          }
          if (task.status === "done" || task.status === "cancelled") {
            return yield* new TodoError({ reason: "invalid_transition" })
          }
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
          }
        }
        yield* save(tasks.map((task) => updated.get(task.id) ?? task))
        return [...updated.values()]
      }, locked)
      const one = Effect.fnUntraced(function* (change: Change) {
        const [task] = yield* triage({ changes: [change] })
        if (task === undefined) {
          return yield* new TodoError({ reason: "corrupt_store" })
        }
        return task
      })
      return Todos.of({
        capture: Effect.fn("Todos.capture")(function* (input: Capture) {
          const parsed = yield* Schema.decodeEffect(Capture, {
            onExcessProperty: "error",
          })(input).pipe(
            Effect.mapError(() => new TodoError({ reason: "invalid_input" })),
          )
          const tasks = yield* read
          if (tasks.some((task) => task.id === parsed.id)) {
            return yield* new TodoError({ reason: "conflict" })
          }
          if (tasks.length >= 500) {
            return yield* new TodoError({ reason: "capacity" })
          }
          const now = DateTime.toEpochMillis(yield* DateTime.now)
          const task: Todo = {
            id: parsed.id,
            title: parsed.title,
            description: parsed.description,
            project: parsed.project,
            priority: parsed.priority,
            sources: parsed.sources ?? [],
            status: "todo",
            revision: 1,
            createdAt: now,
            updatedAt: now,
          }
          yield* save([...tasks, task])
          return task
        }, locked),
        list: Effect.fn("Todos.list")(function* (input: List) {
          const parsed = yield* Schema.decodeEffect(List, {
            onExcessProperty: "error",
          })(input).pipe(
            Effect.mapError(() => new TodoError({ reason: "invalid_input" })),
          )
          const state = parsed.state ?? "all"
          const query = parsed.query?.toLowerCase()
          const tasks = (yield* read)
            .filter((task) => {
              const closed =
                task.status === "done" || task.status === "cancelled"
              if (state === "open" && closed) return false
              if (state === "closed" && !closed) return false
              if (parsed.status !== undefined && task.status !== parsed.status)
                return false
              if (
                parsed.project !== undefined &&
                task.project !== parsed.project
              )
                return false
              if (parsed.after !== undefined && !(task.id > parsed.after))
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
            })
            .sort((a, b) => {
              if (a.id === b.id) return 0
              return a.id < b.id ? -1 : 1
            })
          const page = tasks.slice(0, parsed.limit)
          return {
            tasks: page,
            next:
              tasks.length > parsed.limit
                ? (page[page.length - 1]?.id ?? null)
                : null,
          }
        }, locked),
        edit: (input) => one({ ...input, _tag: "Edit" }),
        setStatus: (input) => one({ ...input, _tag: "SetStatus" }),
        complete: (input) => one({ ...input, _tag: "Complete" }),
        cancel: (input) => one({ ...input, _tag: "Cancel" }),
        triage,
      })
    }),
  )
}
