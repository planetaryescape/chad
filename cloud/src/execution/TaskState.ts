import { sql } from "drizzle-orm"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { canonical, D1ExecutionStore, retryConflict } from "./D1Store.ts"
import { ExecutionError, type Failure } from "./Errors.ts"
import * as P from "./Protocol.ts"
import { NativeObject, NativeTaskFields } from "./Snapshot.ts"

export const UpdateTasks = Schema.Struct({
  identity: P.MachineIdentity,
  sessionId: P.SessionId,
  taskRevision: P.Sequence,
  tasks: NativeTaskFields.fields.tasks,
})
export type UpdateTasks = typeof UpdateTasks.Type
export const TaskStateResult = Schema.Struct({
  applied: Schema.Boolean,
  taskRevision: P.Sequence,
})
export type TaskStateResult = typeof TaskStateResult.Type

export class TaskState extends Context.Service<
  TaskState,
  {
    readonly update: (
      principal: P.MachineId,
      input: UpdateTasks,
    ) => Effect.Effect<TaskStateResult, Failure>
  }
>()("chad/cloud/execution/TaskState") {}

export const taskStateLayer = Layer.effect(
  TaskState,
  Effect.gen(function* () {
    const store = yield* D1ExecutionStore
    const update = Effect.fn("TaskState.update")(function* (
      principal: P.MachineId,
      raw: UpdateTasks,
    ) {
      const input = yield* Schema.decodeUnknownEffect(UpdateTasks)(raw).pipe(
        Effect.mapError(() => new ExecutionError({ reason: "InvalidInput" })),
      )
      yield* store.authorize(principal, input.identity)
      const current = yield* store.session(input.sessionId)
      if (current.machineId !== principal)
        return yield* new ExecutionError({ reason: "WrongMachine" })
      if (current.ended)
        return yield* new ExecutionError({ reason: "SessionEnded" })
      const snapshot = yield* store.snapshotState(input.sessionId)
      const previous = Schema.decodeUnknownOption(NativeTaskFields)(
        snapshot.nativeState,
      )
      if (
        Option.isSome(previous) &&
        previous.value.producerIncarnation === input.identity.incarnationId
      ) {
        if (input.taskRevision < previous.value.taskRevision)
          return { applied: false, taskRevision: previous.value.taskRevision }
        if (input.taskRevision === previous.value.taskRevision) {
          if (canonical(input.tasks) !== canonical(previous.value.tasks))
            return yield* new ExecutionError({ reason: "RequestConflict" })
          return { applied: false, taskRevision: previous.value.taskRevision }
        }
      }
      const object = Schema.decodeUnknownOption(NativeObject)(
        snapshot.nativeState,
      )
      if (snapshot.nativeState != null && Option.isNone(object))
        return yield* new ExecutionError({ reason: "InvalidInput" })
      const nativeState = {
        ...(Option.isSome(object) ? object.value : {}),
        tasks: input.tasks,
        taskRevision: input.taskRevision,
        producerIncarnation: input.identity.incarnationId,
      }
      yield* store.commit(
        current,
        [store.snapshotWrite(input.sessionId, { ...snapshot, nativeState })],
        input.identity,
        sql`EXISTS (SELECT 1 FROM execution_sessions
          WHERE session_id = ${input.sessionId} AND machine_id = ${principal} AND ended = 0)`,
      )
      return { applied: true, taskRevision: input.taskRevision }
    }, retryConflict)
    return TaskState.of({ update })
  }),
)
