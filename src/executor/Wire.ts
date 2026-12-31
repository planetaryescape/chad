import { Effect, Schema } from "effect"
import type { Config } from "./Config.ts"
import * as RemoteHttp from "./RemoteHttp.ts"
import { CloudError, Snapshot } from "./Protocol.ts"

export const Id = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}$/),
)
export const Sequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
export const Committed = Schema.Int.check(Schema.isGreaterThanOrEqualTo(-1))
export const Limit = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 100 }),
)
export const Json = Schema.Json.check(
  Schema.makeFilter(
    (value) => new TextEncoder().encode(JSON.stringify(value)).length <= 16384,
  ),
)
export const HistoryJson = Schema.Json.check(
  Schema.makeFilter(
    (value) => new TextEncoder().encode(JSON.stringify(value)).length <= 524288,
  ),
)
const Text = Schema.String.check(Schema.isMaxLength(16384))
export const Identity = Schema.Struct({
  machineId: Id,
  incarnationId: Id,
})
export const TaskStateInput = Schema.Struct({
  identity: Identity,
  sessionId: Id,
  taskRevision: Sequence,
  tasks: Schema.Array(
    Schema.Struct({
      id: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
      kind: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
    }),
  ).check(Schema.isMaxLength(1024)),
})
export const TaskStateResult = Schema.Struct({
  applied: Schema.Boolean,
  taskRevision: Sequence,
})
export const taskState = Effect.fnUntraced(function* (config: Config) {
  const post = yield* RemoteHttp.make(config)
  return Effect.fnUntraced(function* (input: typeof TaskStateInput.Type) {
    const parsed = yield* Schema.decodeEffect(TaskStateInput)(input).pipe(
      Effect.mapError(
        () =>
          new CloudError({
            operation: "/api/execution/tasks",
            reason: "InvalidInput",
          }),
      ),
    )
    return yield* post("/api/execution/tasks", parsed, TaskStateResult)
  })
})
export const ResetMarker = Schema.Struct({
  previousSessionId: Id,
  operationId: Id,
})
export const ResetTarget = Schema.Struct({
  workspaceId: Id,
  connectionId: Id,
  threadId: Id,
  actorId: Id,
})
export const ResetItem = Schema.Struct({
  session: Schema.Struct({
    sessionId: Id,
    threadId: Id,
    machineId: Id,
    revision: Sequence,
    ended: Schema.Boolean,
    successorId: Schema.NullOr(Id),
  }),
  reset: ResetMarker,
  target: Schema.NullOr(ResetTarget),
  kind: Schema.NullOr(Schema.Literals(["direct", "channel", "thread"])),
})
export const ResetListInput = Schema.Struct({
  identity: Identity,
  after: Schema.optionalKey(Id),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 })),
})
export const ResetList = Schema.Struct({
  items: Schema.Array(ResetItem).check(Schema.isMaxLength(20)),
  next: Schema.NullOr(Id),
})
export const ResetInput = Schema.Struct({
  identity: Identity,
  sessionId: Id,
  operationId: Id,
  cursor: Schema.optionalKey(Id),
})
const ResetEntry = Schema.Struct({
  sessionId: Id,
  previousSessionId: Id,
  operationId: Id,
  claimed: Schema.Boolean,
})
export const ResetClaimed = Schema.Struct({
  claimed: Schema.Boolean,
  next: Schema.NullOr(Id),
  entries: Schema.Array(ResetEntry).check(Schema.isMaxLength(100)),
})
export const ResetPeek = Schema.Struct({
  claimed: Schema.Literal(false),
  next: Schema.NullOr(Id),
  entries: Schema.Array(
    Schema.Struct({
      ...ResetEntry.fields,
      claimed: Schema.Literal(false),
    }),
  ).check(Schema.isMaxLength(100)),
})
export const Execution = Schema.Struct({
  sessionId: Id,
  requestKey: Id,
  turnId: Id,
  attemptId: Id,
  machine: Identity,
})
export type Execution = typeof Execution.Type
const IngressId = Schema.NonEmptyString.check(Schema.isMaxLength(256))
export const ModelSettings = Schema.Struct({
  main: Schema.optionalKey(IngressId),
  subagent: Schema.optionalKey(Schema.NullOr(IngressId)),
  summarizer: Schema.optionalKey(Schema.NullOr(IngressId)),
  fast: Schema.optionalKey(Schema.Boolean),
})
export const MentionContext = Schema.Struct({
  kind: Schema.optionalKey(Schema.Literals(["channel", "thread", "direct"])),
  known: Schema.Boolean,
})
export const Command = Schema.TaggedStruct("Command", {
  command: Schema.Literals(["status", "safe", "model", "mention"]),
  to: Schema.optionalKey(Schema.Literals(["on", "off"])),
  model: Schema.optionalKey(ModelSettings),
  mention: Schema.optionalKey(MentionContext),
  target: Schema.Struct({
    workspaceId: IngressId,
    connectionId: IngressId,
    threadId: IngressId,
    actorId: IngressId,
    eventId: IngressId,
  }),
}).check(
  Schema.makeFilter(
    (input) =>
      (input.command === "safe" ||
        input.command === "mention" ||
        input.to === undefined) &&
      (input.command === "model" || input.model === undefined) &&
      (input.command === "mention"
        ? input.mention !== undefined
        : input.mention === undefined),
  ),
)
export const Payload = Schema.TaggedUnion({
  Message: {
    text: Text,
    source: Id,
    metadata: Schema.optionalKey(Schema.Json),
  },
  Plugin: { plugin: Id, input: Json },
  Command: {
    command: Command.fields.command,
    to: Command.fields.to,
    model: Command.fields.model,
    mention: Command.fields.mention,
    target: Command.fields.target,
  },
})
export const Request = Schema.Struct({
  sessionId: Id,
  requestKey: Id,
  turnId: Id,
  payload: Payload,
  createdAt: Sequence,
})
export type Request = typeof Request.Type
export const Event = Schema.TaggedUnion({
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
})
export const Outcome = Schema.TaggedUnion({
  Succeeded: { result: Json },
  Failed: { reason: Text },
  Stopped: { reason: Text },
})
export type Outcome = typeof Outcome.Type
export const Connect = Schema.Struct({
  machineId: Id,
  incarnationId: Id,
  protocolVersion: Schema.Literal(1),
})
export const Connected = Schema.Struct({
  machine: Identity,
  protocolVersion: Schema.Literal(1),
})
export const Machine = Schema.Struct({
  machineId: Id,
  name: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
  capabilities: Schema.Array(Id).check(Schema.isMaxLength(64)),
  readyCapabilities: Schema.Array(Id).check(Schema.isMaxLength(64)),
  incarnationId: Schema.NullOr(Id),
  revoked: Schema.Boolean,
  presence: Schema.Literals(["Connected", "ContactLost"]),
  lastSeenAt: Sequence,
  revision: Sequence,
})
export const WorkInput = Schema.Struct({
  incarnationId: Id,
  after: Schema.NullOr(Id),
  limit: Limit,
})
export const Work = Schema.Struct({
  requests: Schema.Array(Request).check(Schema.isMaxLength(100)),
  next: Schema.NullOr(Id),
})
export const Claim = Schema.Struct({
  requestKey: Id,
  incarnationId: Id,
  operationId: Id,
})
export const Claimed = Schema.TaggedUnion({
  Granted: { execution: Execution, request: Request },
  AlreadyFinished: { outcome: Outcome },
})
export const Checkpoint = Schema.Struct({
  execution: Execution,
  operationId: Id,
  firstSequence: Sequence,
  events: Schema.Array(Event).check(Schema.isMaxLength(32)),
})
export const Checkpointed = Schema.Struct({ committedThrough: Committed })
export const Complete = Schema.Struct({
  execution: Execution,
  operationId: Id,
  outcome: Outcome,
  checkpoint: Schema.Struct({
    firstSequence: Sequence,
    events: Checkpoint.fields.events,
  }),
})
export const Completed = Schema.Struct({
  outcome: Outcome,
  committedThrough: Committed,
})
export const Interrupt = Schema.Struct({
  execution: Execution,
  operationId: Id,
  reason: Text,
})
export const Attempt = Schema.Struct({
  execution: Execution,
  state: Schema.Literals(["Running", "Interrupted", "Finished", "Reconciled"]),
  committedThrough: Committed,
  outcome: Schema.NullOr(Outcome),
  interruption: Schema.NullOr(Text),
})
export const Reconcile = Schema.Struct({
  execution: Execution,
  incarnationId: Id,
  operationId: Id,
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
export const Reconciled = Schema.TaggedUnion({
  Resumed: {
    execution: Execution,
    previousAttemptId: Id,
    committedThrough: Committed,
  },
  Stopped: {
    execution: Execution,
    outcome: Outcome,
    committedThrough: Committed,
  },
})
export const Control = Schema.Struct({
  operationId: Id,
  execution: Execution,
  control: Schema.TaggedUnion({
    Steer: { text: Text, metadata: Schema.optionalKey(Schema.Json) },
    Stop: { reason: Text },
  }),
  acknowledged: Schema.Boolean,
})
export const ControlsInput = Schema.Struct({
  execution: Execution,
  after: Schema.NullOr(Id),
  limit: Limit,
})
export const Controls = Schema.Struct({
  controls: Schema.Array(Control).check(Schema.isMaxLength(100)),
  next: Schema.NullOr(Id),
})
export const Acknowledge = Schema.Struct({
  execution: Execution,
  operationId: Id,
})
export const SnapshotInput = Schema.Struct({
  execution: Execution,
  after: Schema.NullOr(Sequence),
  limit: Limit,
  expectedRevision: Schema.NullOr(Sequence),
})
export const SnapshotResult = Schema.Struct({
  ...Snapshot.fields,
  history: Schema.Array(Schema.Json).check(Schema.isMaxLength(100)),
  next: Schema.NullOr(Sequence),
  revision: Sequence,
})
export const AttemptsInput = Schema.Struct({
  incarnationId: Id,
  after: Schema.NullOr(Id),
  limit: Limit,
})
export const Attempts = Schema.Struct({
  attempts: Schema.Array(Attempt).check(Schema.isMaxLength(100)),
  next: Schema.NullOr(Id),
})
export const ReportCapabilities = Schema.Struct({
  machineId: Id,
  incarnationId: Id,
  capabilities: Schema.Array(Id).check(Schema.isMaxLength(64)),
})
