import { Context, Effect, Schema } from "effect"
import * as C from "./CatalogModel.ts"
import * as Note from "./Note.ts"
import * as Todo from "./TodoModel.ts"
import * as M from "./MetadataModel.ts"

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
/**
 * A phone write arriving through a sync source: its already-positioned events
 * and receipt commit in the same batch as the rows they describe.
 */
export interface SyncCommit {
  readonly kind: "tasks" | "notes"
  readonly cursor: number
  readonly events: ReadonlyArray<{
    readonly cursor: number
    readonly actorId: string
    readonly commandId: string
    readonly event: string
  }>
  readonly receipt: {
    readonly actorId: string
    readonly commandId: string
    readonly generation: string
    readonly fingerprint: string
    readonly command: string
    readonly outcome: string
  }
}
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
    readonly metadataGet: (
      target: M.Target,
    ) => Effect.Effect<M.Entry, M.MetadataError>
    readonly metadataList: (
      input: M.List,
    ) => Effect.Effect<typeof M.Page.Type, M.MetadataError>
    readonly metadataSetHandoff: (
      input: M.SetHandoff,
    ) => Effect.Effect<M.Entry, M.MetadataError>
    readonly commit: (
      before: Workspace,
      after: Workspace,
      capture?: {
        readonly kind: "task" | "note"
        readonly id: string
        readonly metadata: M.Capture
      },
      sync?: SyncCommit,
    ) => Effect.Effect<void, WorkspaceError>
  }
>()("chad/cloud/workspace/WorkspaceStore") {}

export const transact = Effect.fnUntraced(function* <A, E>(
  store: WorkspaceStore["Service"],
  operation: (
    state: Workspace,
  ) => Effect.Effect<{ readonly value: A; readonly state: Workspace }, E>,
  read: Effect.Effect<Workspace, WorkspaceError> = store.read,
  capture?: {
    readonly kind: "task" | "note"
    readonly id: string
    readonly metadata: M.Capture
  },
) {
  const before = yield* read
  const result = yield* operation(before)
  if (result.state !== before)
    yield* store.commit(before, result.state, capture)
  return result.value
})
