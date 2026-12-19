import { Schema } from "effect"

export const Id = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(512),
)
export const Sequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
export const MachineIdentity = Schema.Struct({
  machineId: Id,
  incarnationId: Id,
})
export type MachineIdentity = typeof MachineIdentity.Type

export const ExecutionRef = Schema.Struct({
  sessionId: Id,
  requestKey: Id,
  turnId: Id,
  attemptId: Id,
  machine: MachineIdentity,
})
export type ExecutionRef = typeof ExecutionRef.Type

export const Usage = Schema.Struct({
  inputTokens: Sequence,
  outputTokens: Sequence,
  cacheRead: Sequence,
  cacheWrite: Sequence,
  contextTokens: Sequence,
})
export type Usage = typeof Usage.Type

export const Event = Schema.Union([
  Schema.TaggedStruct("System", { system: Schema.String }),
  Schema.TaggedStruct("TurnMetadata", { model: Schema.NullOr(Schema.String) }),
  Schema.TaggedStruct("NativeState", { value: Schema.Json }),
  Schema.TaggedStruct("HistoryAppended", {
    messages: Schema.Array(Schema.Json),
    environment: Schema.Json,
  }),
  Schema.TaggedStruct("HistoryReplaced", {
    messages: Schema.Array(Schema.Json),
    environment: Schema.Json,
  }),
  Schema.TaggedStruct("HistoryReplacementChunk", {
    replacementId: Id,
    chunk: Sequence,
    final: Schema.Boolean,
    messages: Schema.Array(Schema.Json),
    environment: Schema.Json,
  }),
  Schema.TaggedStruct("Usage", { usage: Usage }),
])
export type Event = typeof Event.Type

export const Outcome = Schema.Union([
  Schema.TaggedStruct("Answered", { summary: Schema.String }),
  Schema.TaggedStruct("Stopped", {}),
  Schema.TaggedStruct("Failed", { reason: Id }),
])
export type Outcome = typeof Outcome.Type

export const Snapshot = Schema.Struct({
  reset: Schema.optionalKey(
    Schema.Struct({
      previousSessionId: Id,
      operationId: Id,
    }),
  ),
  startedAt: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  nativeState: Schema.optionalKey(Schema.Json),
  threadId: Schema.optionalKey(Id),
  payload: Schema.optionalKey(Schema.Json),
  metadata: Schema.optionalKey(Schema.Json),
  history: Schema.Array(Schema.Json),
  environment: Schema.NullOr(Schema.Json),
  system: Schema.NullOr(Schema.String),
  prompt: Schema.String,
  promptHeld: Schema.Boolean,
  resumed: Schema.Boolean,
  usage: Usage,
  committedThrough: Schema.Int.check(Schema.isGreaterThanOrEqualTo(-1)),
})
export type Snapshot = typeof Snapshot.Type

export const Connect = Schema.Struct({
  protocolVersion: Schema.Literal(1),
  machine: MachineIdentity,
  operationId: Id,
})
export type Connect = typeof Connect.Type
export const Connected = Schema.Struct({
  protocolVersion: Schema.Literal(1),
  machine: MachineIdentity,
})

export const Reconcile = Schema.Struct({
  ...Connect.fields,
  previousIncarnationId: Schema.NullOr(Id),
  predecessor: Schema.Literals(["LockAcquired", "Unknown"]),
})
export type Reconcile = typeof Reconcile.Type
export const Recovered = Schema.Struct({
  execution: ExecutionRef,
  snapshot: Snapshot,
})
export type Recovered = typeof Recovered.Type
export const Reconciled = Schema.Union([
  Schema.TaggedStruct("Ready", {
    recovered: Schema.Array(Recovered).check(Schema.isMaxLength(20)),
  }),
  Schema.TaggedStruct("Unresolved", {
    executions: Schema.Array(ExecutionRef).check(Schema.isMaxLength(100)),
  }),
])
export type Reconciled = typeof Reconciled.Type

export const Work = Schema.Struct({
  requests: Schema.Array(
    Schema.Struct({ sessionId: Id, requestKey: Id }),
  ).check(Schema.isMaxLength(20)),
  next: Schema.NullOr(Id),
})
export type Work = typeof Work.Type
export const Claim = Schema.Struct({
  ...Connect.fields,
  sessionId: Id,
  requestKey: Id,
})
export type Claim = typeof Claim.Type
export const Claimed = Schema.Union([
  Schema.TaggedStruct("Granted", {
    execution: ExecutionRef,
    snapshot: Snapshot,
  }),
  Schema.TaggedStruct("AlreadyFinished", { outcome: Outcome }),
])
export type Claimed = typeof Claimed.Type

export const Checkpoint = Schema.Struct({
  protocolVersion: Schema.Literal(1),
  execution: ExecutionRef,
  operationId: Id,
  firstSequence: Sequence,
  events: Schema.Array(Event).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(20),
  ),
})
export type Checkpoint = typeof Checkpoint.Type
export const Checkpointed = Schema.Struct({ committedThrough: Sequence })
export const Complete = Schema.Struct({
  protocolVersion: Schema.Literal(1),
  execution: ExecutionRef,
  operationId: Id,
  committedThrough: Schema.Int.check(Schema.isGreaterThanOrEqualTo(-1)),
  outcome: Outcome,
})
export type Complete = typeof Complete.Type
export const Completed = Schema.Struct({ outcome: Outcome })

export class CloudError extends Schema.TaggedError<CloudError>()(
  "CloudExecutorError",
  {
    operation: Schema.String,
    reason: Schema.Literals([
      "Transport",
      "Rejected",
      "InvalidResponse",
      "InvalidInput",
      "Unresolved",
      "WrongExecution",
      "CapabilityUnavailable",
      "LocalExecution",
      "LockHeld",
      "RecoveryState",
    ]),
    status: Schema.optional(Schema.Int),
    remoteReason: Schema.optional(
      Schema.Literals([
        "NotFound",
        "Forbidden",
        "WrongMachine",
        "StaleIncarnation",
        "RevisionConflict",
        "AttemptConflict",
        "UnresolvedAttempt",
        "UnavailableCapability",
        "RequestConflict",
        "SequenceConflict",
        "SessionEnded",
        "InvalidTransition",
        "InvalidInput",
        "Unavailable",
        "CorruptData",
      ]),
    ),
  },
) {}
