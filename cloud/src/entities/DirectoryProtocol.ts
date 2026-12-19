import { PrimaryKey, Schema } from "effect"
import { ClusterSchema, Entity } from "effect/cluster"
import { Rpc } from "effect/rpc"
import {
  Cancel,
  Queue,
  Save,
  Seed,
  State,
  TimerError,
} from "./TimerProtocol.ts"
import { fingerprint } from "./CommandIdentity.ts"

export const TimerId = Schema.NonEmptyString.check(Schema.isMaxLength(2048))
export const List = Schema.Struct({
  after: Schema.NullOr(Schema.String),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16 })),
  machineId: Schema.optionalKey(Schema.NonEmptyString),
})
export type List = typeof List.Type
export const Page = Schema.Struct({
  timers: Schema.Array(Schema.Struct({ timerId: TimerId, state: State })),
  next: Schema.NullOr(Schema.String),
})

export class ForwardSave extends Schema.Class<ForwardSave>("cloud/Timers/Save")(
  {
    timerId: TimerId,
    command: Save,
  },
) {
  [PrimaryKey.symbol]() {
    return fingerprint(this)
  }
}
export class ForwardCancel extends Schema.Class<ForwardCancel>(
  "cloud/Timers/Cancel",
)({
  timerId: TimerId,
  command: Cancel,
}) {
  [PrimaryKey.symbol]() {
    return fingerprint(this)
  }
}
export class ForwardQueue extends Schema.Class<ForwardQueue>(
  "cloud/Timers/Queue",
)({
  timerId: TimerId,
  command: Queue,
}) {
  [PrimaryKey.symbol]() {
    return fingerprint(this)
  }
}
export class ForwardSeed extends Schema.Class<ForwardSeed>("cloud/Timers/Seed")(
  {
    timerId: TimerId,
    command: Seed,
  },
) {
  [PrimaryKey.symbol]() {
    return fingerprint(this)
  }
}
export const Directory = Entity.make("CloudTimerDirectory", [
  Rpc.make("seed", {
    payload: ForwardSeed,
    success: Schema.Int,
    error: TimerError,
  }).annotate(ClusterSchema.Persisted, true),
  Rpc.make("save", {
    payload: ForwardSave,
    success: Schema.Int,
    error: TimerError,
  }).annotate(ClusterSchema.Persisted, true),
  Rpc.make("cancel", {
    payload: ForwardCancel,
    success: Schema.Int,
    error: TimerError,
  }).annotate(ClusterSchema.Persisted, true),
  Rpc.make("queue", { payload: ForwardQueue, error: TimerError }).annotate(
    ClusterSchema.Persisted,
    true,
  ),
  Rpc.make("list", { payload: List, success: Page, error: TimerError }),
])
