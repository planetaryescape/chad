import { Context, Effect, Schema } from "effect"
import { type Admitted, TimerError } from "./TimerProtocol.ts"

export const Observation = Schema.Union([
  Schema.TaggedStruct("Pending", {}),
  Schema.TaggedStruct("Finished", { completedAt: Schema.Int }),
])
export type Observation = typeof Observation.Type

export class TimerDispatch extends Context.Service<
  TimerDispatch,
  {
    readonly ready: (admitted: Admitted) => Effect.Effect<boolean, TimerError>
    readonly reconcile: (
      admitted: Admitted,
    ) => Effect.Effect<Observation, TimerError>
  }
>()("chad/cloud/entities/TimerDispatch") {}

export type TimerCheckpointName =
  | "ControlCommitted"
  | "QueuedWritten"
  | "AdmittedWritten"
  | "CompletionWritten"
  | "CompletionObserved"
  | "DispatchObserved"
  | "WakeWritten"
  | "WakeArmed"
  | "DirectoryWritten"
  | "DirectoryForwarded"

export class TimerCheckpoint extends Context.Service<
  TimerCheckpoint,
  {
    readonly reached: (name: TimerCheckpointName) => Effect.Effect<void>
  }
>()("chad/cloud/entities/TimerCheckpoint") {}
