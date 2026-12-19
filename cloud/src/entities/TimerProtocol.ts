import { createHash } from "node:crypto"
import { DateTime, PrimaryKey, Schema } from "effect"
import { ClusterSchema, DeliverAt, Entity } from "effect/cluster"
import { Rpc } from "effect/rpc"
import { fingerprint } from "./CommandIdentity.ts"
import { GateIdentity } from "../import/Gate.ts"
import * as P from "../execution/Protocol.ts"

const encodedSize = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)).length
const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const OperationId = Schema.NonEmptyString.check(Schema.isMaxLength(128))
const Timestamp = Schema.Int.check(
  Schema.isBetween({
    minimum: -8640000000000000,
    maximum: 8640000000000000,
  }),
)

export const Run = Schema.Struct({
  key: Schema.toEncoded(P.RequestKey),
  machineId: Schema.toEncoded(P.MachineId),
  plugin: Schema.NonEmptyString,
  thread: Schema.toEncoded(P.ThreadId),
  prompt: Schema.String,
  label: Schema.String,
  mention: Schema.NullOr(Schema.String),
}).check(
  Schema.makeFilter((run) => encodedSize(run) <= 12000, {
    message: "Timer run exceeds its durable payload limit",
  }),
)
export type Run = typeof Run.Type

export const Definition = Schema.Struct({
  run: Run,
  at: Timestamp,
  recurrence: Schema.NullOr(
    Schema.Struct({
      cron: Schema.NonEmptyString,
      timezone: Schema.NonEmptyString,
    }),
  ),
})
export type Definition = typeof Definition.Type

export const Occurrence = Schema.Struct({
  revision: Revision,
  scheduledAt: Timestamp,
})

export const Admitted = Schema.Struct({
  run: Run,
  occurrence: Schema.NullOr(Occurrence),
})
export type Admitted = typeof Admitted.Type

export const State = Schema.Struct({
  formatVersion: Schema.Literal(2),
  ownerMachineId: Schema.NullOr(Schema.String),
  revision: Revision,
  generation: Revision,
  desired: Schema.NullOr(Definition),
  active: Schema.NullOr(Admitted),
  queued: Schema.Array(Admitted),
  wakeAt: Schema.NullOr(Timestamp),
}).check(
  Schema.makeFilter((state) => encodedSize(state) <= 64000, {
    message: "Timer state exceeds its durable payload limit",
  }),
)
export type State = typeof State.Type

export class TimerError extends Schema.TaggedError<TimerError>()("TimerError", {
  reason: Schema.Literals([
    "RevisionConflict",
    "InvalidSchedule",
    "QueueFull",
    "CorruptState",
    "DispatchUnavailable",
    "OperationConflict",
    "Forbidden",
    "NotFound",
  ]),
}) {}

export class Save extends Schema.Class<Save>("cloud/Timer/Save")({
  operationId: OperationId,
  expectedRevision: Revision,
  definition: Definition,
  authorizedMachineId: Schema.optionalKey(Schema.NonEmptyString),
  authorizedGeneration: Schema.optionalKey(Revision),
}) {
  [PrimaryKey.symbol]() {
    return fingerprint([
      "Save",
      this.operationId,
      this.expectedRevision,
      this.definition,
      this.authorizedMachineId ?? null,
    ])
  }
}

export class Cancel extends Schema.Class<Cancel>("cloud/Timer/Cancel")({
  operationId: OperationId,
  expectedRevision: Revision,
  authorizedMachineId: Schema.optionalKey(Schema.NonEmptyString),
  authorizedGeneration: Schema.optionalKey(Revision),
}) {
  [PrimaryKey.symbol]() {
    return fingerprint([
      "Cancel",
      this.operationId,
      this.expectedRevision,
      this.authorizedMachineId ?? null,
    ])
  }
}

export class Queue extends Schema.Class<Queue>("cloud/Timer/Queue")({
  run: Run,
  authorizedMachineId: Schema.optionalKey(Schema.NonEmptyString),
  authorizedGeneration: Schema.optionalKey(Revision),
}) {
  [PrimaryKey.symbol]() {
    return fingerprint(["Queue", this.run, this.authorizedMachineId ?? null])
  }
}

export class Seed extends Schema.Class<Seed>("cloud/Timer/Seed")({
  operationId: OperationId,
  definition: Schema.NullOr(Definition),
  ownerMachineId: Schema.NonEmptyString,
  import: GateIdentity,
  queued: Schema.optionalKey(
    Schema.Array(Admitted).check(Schema.isMaxLength(128)),
  ),
}) {
  [PrimaryKey.symbol]() {
    return fingerprint(this)
  }
}

export class Wake extends Schema.Class<Wake>("cloud/Timer/Wake")({
  generation: Revision,
  at: Timestamp,
}) {
  [PrimaryKey.symbol]() {
    return String(this.generation)
  }
  [DeliverAt.symbol]() {
    return DateTime.makeUnsafe(this.at)
  }
}

export const Timer = Entity.make("CloudTimer", [
  Rpc.make("seed", {
    payload: Seed,
    success: Schema.Int,
    error: TimerError,
  }).annotate(ClusterSchema.Persisted, true),
  Rpc.make("save", {
    payload: Save,
    success: Schema.Int,
    error: TimerError,
  }).annotate(ClusterSchema.Persisted, true),
  Rpc.make("cancel", {
    payload: Cancel,
    success: Schema.Int,
    error: TimerError,
  }).annotate(ClusterSchema.Persisted, true),
  Rpc.make("queue", {
    payload: Queue,
    error: TimerError,
  }).annotate(ClusterSchema.Persisted, true),
  Rpc.make("wake", { payload: Wake }).annotate(ClusterSchema.Persisted, true),
  Rpc.make("inspect", { success: State, error: TimerError }),
  Rpc.make("inspectForMachine", {
    payload: { machineId: Schema.NonEmptyString },
    success: State,
    error: TimerError,
  }),
])

export const initial: State = {
  formatVersion: 2,
  ownerMachineId: null,
  revision: 0,
  generation: 0,
  desired: null,
  active: null,
  queued: [],
  wakeAt: null,
}

export const occurrenceKey = (timerId: string, revision: number, at: number) =>
  `timer/${createHash("sha256")
    .update(JSON.stringify([timerId, revision, at]))
    .digest("hex")}`
