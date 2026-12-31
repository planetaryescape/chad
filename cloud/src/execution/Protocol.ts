import { Schema } from "effect"

const jsonBytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)).byteLength
const IngressIdentifier = Schema.NonEmptyString.check(Schema.isMaxLength(256))
const Identifier = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}$/),
)
const ExecutionKey = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._:/#-]{0,255}$/),
)
export const MachineId = Identifier.pipe(Schema.brand("MachineId"))
export const IncarnationId = Identifier.pipe(Schema.brand("IncarnationId"))
export const SessionId = Identifier.pipe(Schema.brand("SessionId"))
export const ThreadId = Identifier.pipe(Schema.brand("ThreadId"))
export const RequestKey = ExecutionKey.pipe(Schema.brand("RequestKey"))
export const TurnId = ExecutionKey.pipe(Schema.brand("TurnId"))
export const AttemptId = Identifier.pipe(Schema.brand("AttemptId"))
export const OperationId = Identifier.pipe(Schema.brand("OperationId"))
export type MachineId = typeof MachineId.Type
export type IncarnationId = typeof IncarnationId.Type
export type SessionId = typeof SessionId.Type
export type AttemptId = typeof AttemptId.Type
export type TurnId = typeof TurnId.Type
export type RequestKey = typeof RequestKey.Type
export type OperationId = typeof OperationId.Type
export const Sequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
export const Timestamp = Sequence
export const PageSize = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 100 }),
)
export const BoundedJson = Schema.Json.check(
  Schema.makeFilter((value) => JSON.stringify(value).length <= 16_384, {
    message: "JSON exceeds 16384 characters",
  }),
)
const Text = Schema.String.check(Schema.isMaxLength(16_384))
export const Capabilities = Schema.Array(Identifier).check(
  Schema.isMaxLength(64),
)
export const MachineIdentity = Schema.Struct({
  machineId: MachineId,
  incarnationId: IncarnationId,
})
export type MachineIdentity = typeof MachineIdentity.Type
export const ExecutionRef = Schema.Struct({
  sessionId: SessionId,
  requestKey: RequestKey,
  turnId: TurnId,
  attemptId: AttemptId,
  machine: MachineIdentity,
})
export type ExecutionRef = typeof ExecutionRef.Type
export const HistoryJson = Schema.Json.check(
  Schema.makeFilter((value) => jsonBytes(value) <= 524_288),
)
export const HistoryMutation = Schema.TaggedUnion({
  HistoryAppended: {
    messages: Schema.Array(Schema.Json),
    environment: Schema.Json,
  },
  HistoryReplaced: {
    messages: Schema.Array(Schema.Json),
    environment: Schema.Json,
  },
  HistoryReplacementChunk: {
    replacementId: OperationId,
    chunk: Sequence,
    final: Schema.Boolean,
    messages: Schema.Array(Schema.Json),
    environment: Schema.Json,
  },
}).check(Schema.makeFilter((value) => jsonBytes(value) <= 524_288))
export const Usage = Schema.Struct({
  inputTokens: Sequence,
  outputTokens: Sequence,
  costUsd: Schema.NullOr(Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))),
  cacheRead: Sequence,
  cacheWrite: Sequence,
  contextTokens: Sequence,
})
export type Usage = typeof Usage.Type
export const SessionContext = Schema.Struct({
  history: Schema.Array(Schema.Json),
  environment: Schema.NullOr(Schema.Json),
  system: Schema.NullOr(Schema.String),
}).check(Schema.makeFilter((value) => jsonBytes(value) <= 524_288))
export type SessionContext = typeof SessionContext.Type
export const ExecutionEvent = Schema.TaggedUnion({
  History: { message: HistoryJson },
  Context: { update: HistoryJson },
  Usage: {
    inputTokens: Sequence,
    outputTokens: Sequence,
    costUsd: Schema.optionalKey(
      Schema.NullOr(Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))),
    ),
    cacheRead: Schema.optionalKey(Sequence),
    cacheWrite: Schema.optionalKey(Sequence),
    contextTokens: Schema.optionalKey(Sequence),
  },
  Restart: { note: Text },
}).check(Schema.makeFilter((value) => jsonBytes(value) <= 524_288))
export type ExecutionEvent = typeof ExecutionEvent.Type
export const ModelSettings = Schema.Struct({
  main: Schema.optionalKey(IngressIdentifier),
  subagent: Schema.optionalKey(Schema.NullOr(IngressIdentifier)),
  summarizer: Schema.optionalKey(Schema.NullOr(IngressIdentifier)),
  fast: Schema.optionalKey(Schema.Boolean),
})
export const MentionContext = Schema.Struct({
  kind: Schema.optionalKey(Schema.Literals(["channel", "thread", "direct"])),
  known: Schema.Boolean,
})
export const RequestPayload = Schema.TaggedUnion({
  Message: {
    text: Text,
    source: Identifier,
    metadata: Schema.optionalKey(Schema.Json),
  },
  Plugin: { plugin: Identifier, input: BoundedJson },
  Command: {
    command: Schema.Literals(["status", "safe", "model", "mention"]),
    to: Schema.optionalKey(Schema.Literals(["on", "off"])),
    model: Schema.optionalKey(ModelSettings),
    mention: Schema.optionalKey(MentionContext),
    target: Schema.Struct({
      workspaceId: IngressIdentifier,
      connectionId: IngressIdentifier,
      threadId: IngressIdentifier,
      actorId: IngressIdentifier,
      eventId: IngressIdentifier,
    }),
  },
})
export const TurnOutcome = Schema.TaggedUnion({
  Succeeded: { result: BoundedJson },
  Failed: { reason: Text },
  Stopped: { reason: Text },
})
export type TurnOutcome = typeof TurnOutcome.Type
export const RegisterMachineInput = Schema.Struct({
  machineId: MachineId,
  name: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
  capabilities: Capabilities,
  credentialHash: Schema.NonEmptyString.check(Schema.isMaxLength(1024)),
})
export type RegisterMachineInput = typeof RegisterMachineInput.Type
export const ConnectInput = Schema.Struct({
  machineId: MachineId,
  incarnationId: IncarnationId,
  protocolVersion: Schema.Literal(1),
})
export type ConnectInput = typeof ConnectInput.Type
export const ReportCapabilitiesInput = Schema.Struct({
  ...MachineIdentity.fields,
  capabilities: Capabilities,
})
export type ReportCapabilitiesInput = typeof ReportCapabilitiesInput.Type
export const SetDrainingInput = Schema.Struct({
  machineId: MachineId,
  expectedRevision: Sequence,
  draining: Schema.Boolean,
})
export type SetDrainingInput = typeof SetDrainingInput.Type
export const Machine = Schema.Struct({
  machineId: MachineId,
  name: RegisterMachineInput.fields.name,
  role: Schema.optionalKey(Schema.Literals(["Executor", "Connector"])),
  capabilities: Capabilities,
  readyCapabilities: Capabilities,
  incarnationId: Schema.NullOr(IncarnationId),
  revoked: Schema.Boolean,
  draining: Schema.Boolean,
  presence: Schema.Literals(["Connected", "ContactLost"]),
  lastSeenAt: Timestamp,
  revision: Sequence,
})
export type Machine = typeof Machine.Type
export const ConnectResult = Schema.Struct({
  machine: MachineIdentity,
  protocolVersion: Schema.Literal(1),
})
export const Session = Schema.Struct({
  sessionId: SessionId,
  threadId: ThreadId,
  machineId: MachineId,
  revision: Sequence,
  ended: Schema.Boolean,
  successorId: Schema.NullOr(SessionId),
})
export type Session = typeof Session.Type
export const CreateSessionInput = Schema.Struct({
  sessionId: SessionId,
  threadId: ThreadId,
  machineId: MachineId,
  context: Schema.optionalKey(SessionContext),
})
export type CreateSessionInput = typeof CreateSessionInput.Type
export const AdmitInput = Schema.Struct({
  sessionId: SessionId,
  expectedMachineId: Schema.optionalKey(MachineId),
  requestKey: RequestKey,
  turnId: TurnId,
  payload: RequestPayload,
  prompt: Schema.optionalKey(Text),
})
export type AdmitInput = typeof AdmitInput.Type
export const WorkRequest = Schema.Struct({
  sessionId: SessionId,
  requestKey: RequestKey,
  turnId: TurnId,
  payload: RequestPayload,
  createdAt: Timestamp,
})
export type WorkRequest = typeof WorkRequest.Type
export const ListWorkInput = Schema.Struct({
  incarnationId: IncarnationId,
  after: Schema.NullOr(RequestKey),
  limit: PageSize,
})
export type ListWorkInput = typeof ListWorkInput.Type
export const ListWorkResult = Schema.Struct({
  requests: Schema.Array(WorkRequest),
  next: Schema.NullOr(RequestKey),
})
export type ListWorkResult = typeof ListWorkResult.Type
export const ClaimInput = Schema.Struct({
  requestKey: RequestKey,
  incarnationId: IncarnationId,
  operationId: OperationId,
})
export type ClaimInput = typeof ClaimInput.Type
export const ClaimResult = Schema.TaggedUnion({
  Granted: { execution: ExecutionRef, request: WorkRequest },
  AlreadyFinished: { outcome: TurnOutcome },
})
export type ClaimResult = typeof ClaimResult.Type
export const CheckpointInput = Schema.Struct({
  execution: ExecutionRef,
  operationId: OperationId,
  firstSequence: Sequence,
  events: Schema.Array(ExecutionEvent).check(Schema.isMaxLength(32)),
}).check(Schema.makeFilter((value) => jsonBytes(value) <= 1_048_576))
export type CheckpointInput = typeof CheckpointInput.Type
export const CheckpointResult = Schema.Struct({
  committedThrough: Schema.Int.check(Schema.isGreaterThanOrEqualTo(-1)),
})
export const ResetContext = Schema.Struct({
  previousSessionId: SessionId,
  operationId: OperationId,
})
export const Snapshot = Schema.Struct({
  reset: Schema.optionalKey(ResetContext),
  startedAt: Schema.optionalKey(Schema.NullOr(Timestamp)),
  nativeState: Schema.optionalKey(Schema.Json),
  threadId: Schema.optionalKey(ThreadId),
  payload: Schema.optionalKey(RequestPayload),
  ...SessionContext.fields,
  prompt: Text,
  promptHeld: Schema.Boolean,
  resumed: Schema.Boolean,
  usage: Usage,
  committedThrough: CheckpointResult.fields.committedThrough,
  next: Schema.NullOr(Sequence),
  revision: Sequence,
  metadata: Schema.optionalKey(Schema.Json),
})
export type Snapshot = typeof Snapshot.Type
export const SnapshotInput = Schema.Struct({
  execution: ExecutionRef,
  after: Schema.NullOr(Sequence),
  limit: PageSize,
  expectedRevision: Schema.NullOr(Sequence),
})
export type SnapshotInput = typeof SnapshotInput.Type
export type CheckpointResult = typeof CheckpointResult.Type
export const CompleteInput = Schema.Struct({
  execution: ExecutionRef,
  operationId: OperationId,
  outcome: TurnOutcome,
  checkpoint: Schema.Struct({
    firstSequence: Sequence,
    events: CheckpointInput.fields.events,
  }),
}).check(Schema.makeFilter((value) => jsonBytes(value) <= 1_048_576))
export type CompleteInput = typeof CompleteInput.Type
export const CompleteResult = Schema.Struct({
  outcome: TurnOutcome,
  committedThrough: CheckpointResult.fields.committedThrough,
})
export type CompleteResult = typeof CompleteResult.Type
export const ReassignInput = Schema.Struct({
  sessionId: SessionId,
  expectedMachineId: Schema.optionalKey(MachineId),
  machineId: MachineId,
  expectedRevision: Sequence,
})
export type ReassignInput = typeof ReassignInput.Type
export const ControlInput = Schema.Struct({
  sessionId: SessionId,
  expectedMachineId: Schema.optionalKey(MachineId),
  operationId: OperationId,
  control: Schema.TaggedUnion({
    Steer: {
      text: Text,
      metadata: Schema.optionalKey(Schema.Json),
    },
    Stop: { reason: Text },
  }),
})
export type ControlInput = typeof ControlInput.Type
export const Control = Schema.Struct({
  operationId: OperationId,
  execution: ExecutionRef,
  control: ControlInput.fields.control,
  acknowledged: Schema.Boolean,
})
export type Control = typeof Control.Type
export const ListControlsInput = Schema.Struct({
  execution: ExecutionRef,
  after: Schema.NullOr(OperationId),
  limit: PageSize,
})
export type ListControlsInput = typeof ListControlsInput.Type
export const ListControlsResult = Schema.Struct({
  controls: Schema.Array(Control),
  next: Schema.NullOr(OperationId),
})
export type ListControlsResult = typeof ListControlsResult.Type
export const AcknowledgeControlInput = Schema.Struct({
  execution: ExecutionRef,
  operationId: OperationId,
})
export type AcknowledgeControlInput = typeof AcknowledgeControlInput.Type
export const ResetInput = Schema.Struct({
  sessionId: SessionId,
  expectedMachineId: Schema.optionalKey(MachineId),
  successorId: SessionId,
  expectedRevision: Sequence,
  operationId: OperationId,
})
export type ResetInput = typeof ResetInput.Type
export const InterruptInput = Schema.Struct({
  execution: ExecutionRef,
  operationId: OperationId,
  reason: Text,
})
export type InterruptInput = typeof InterruptInput.Type
export const ResolveStoppedInput = Schema.Struct({
  execution: ExecutionRef,
  expectedMachineId: Schema.optionalKey(MachineId),
  operationId: OperationId,
  reason: Text,
})
export type ResolveStoppedInput = typeof ResolveStoppedInput.Type
export const ReconcileInput = Schema.Struct({
  execution: ExecutionRef,
  expectedMachineId: Schema.optionalKey(MachineId),
  incarnationId: IncarnationId,
  operationId: OperationId,
  authorization: Schema.TaggedUnion({
    PredecessorStopped: {
      evidence: Schema.NonEmptyString.check(Schema.isMaxLength(4096)),
    },
    OwnerConfirmedStopped: {
      evidence: Schema.NonEmptyString.check(Schema.isMaxLength(4096)),
    },
  }),
  note: Text,
})
export type ReconcileInput = typeof ReconcileInput.Type
export const ReconcileResult = Schema.TaggedUnion({
  Resumed: {
    execution: ExecutionRef,
    previousAttemptId: AttemptId,
    committedThrough: CheckpointResult.fields.committedThrough,
  },
  Stopped: {
    execution: ExecutionRef,
    outcome: TurnOutcome,
    committedThrough: CheckpointResult.fields.committedThrough,
  },
})
export type ReconcileResult = typeof ReconcileResult.Type
export const Attempt = Schema.Struct({
  execution: ExecutionRef,
  state: Schema.Literals(["Running", "Interrupted", "Finished", "Reconciled"]),
  committedThrough: CheckpointResult.fields.committedThrough,
  outcome: Schema.NullOr(TurnOutcome),
  interruption: Schema.NullOr(Text),
})
export type Attempt = typeof Attempt.Type
export const ListAttemptsInput = Schema.Struct({
  incarnationId: IncarnationId,
  after: Schema.NullOr(AttemptId),
  limit: PageSize,
})
export type ListAttemptsInput = typeof ListAttemptsInput.Type
export const ListAttemptsResult = Schema.Struct({
  attempts: Schema.Array(Attempt),
  next: Schema.NullOr(AttemptId),
})
export type ListAttemptsResult = typeof ListAttemptsResult.Type
