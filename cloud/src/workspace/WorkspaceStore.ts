import { Context, Effect, Schema } from "effect"
import * as C from "./CatalogModel.ts"
import * as Note from "./Note.ts"
import * as Todo from "./TodoModel.ts"

export const Workspace = Schema.Struct({
  revision: C.Revision,
  tasks: Schema.Array(Todo.Todo),
  notes: Schema.Array(Note.Note),
  catalog: C.Snapshot,
})
export type Workspace = typeof Workspace.Type
export class WorkspaceError extends Schema.TaggedError<WorkspaceError>()(
  "WorkspaceError",
  {
    reason: Schema.Literals([
      "conflict",
      "capacity",
      "storage",
      "corrupt_store",
    ]),
  },
) {}
export class WorkspaceStore extends Context.Service<
  WorkspaceStore,
  {
    readonly read: Effect.Effect<Workspace, WorkspaceError>
    readonly revision: Effect.Effect<number, WorkspaceError>
    readonly readRows: (
      tasks: ReadonlyArray<string>,
      notes: ReadonlyArray<string>,
    ) => Effect.Effect<Workspace, WorkspaceError>
    readonly scanTasks: (
      after: string | undefined,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<Todo.Todo>, WorkspaceError>
    readonly scanNotes: (
      after: string | undefined,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<Note.Note>, WorkspaceError>
    readonly commit: (
      before: Workspace,
      after: Workspace,
    ) => Effect.Effect<void, WorkspaceError>
  }
>()("chad/cloud/workspace/WorkspaceStore") {}

export const transact = Effect.fnUntraced(function* <A, E>(
  store: WorkspaceStore["Service"],
  operation: (
    state: Workspace,
  ) => Effect.Effect<{ readonly value: A; readonly state: Workspace }, E>,
  read: Effect.Effect<Workspace, WorkspaceError> = store.read,
) {
  const before = yield* read
  const result = yield* operation(before)
  if (result.state !== before) yield* store.commit(before, result.state)
  return result.value
})
