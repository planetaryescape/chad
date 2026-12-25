import { DateTime, Option, Schema } from "effect"
import { Identifier as WorkspaceIdentifier } from "../workspace/TodoModel.ts"

export const AsphodelPlugin = "asphodel"
export const SnapshotKey = "asphodel/snapshot/v1"
export const CommandsKey = "asphodel/commands/v1"
export const ResultsKey = "asphodel/results/v1"

export const StaleAfterMs = 120_000
export const MaxPendingCommands = 50
export const CommandPruneAgeMs = 24 * 60 * 60 * 1000
export const MaxCasRetries = 5

export const PurgeState = Schema.Literals(["unchecked", "running", "paused"])
export type PurgeState = typeof PurgeState.Type

export const LlmRetrying = Schema.Struct({
  caller: Schema.String,
  since: Schema.String,
  attempts: Schema.Int,
  error: Schema.String,
})
export type LlmRetrying = typeof LlmRetrying.Type

export const MemoryHealth = Schema.Struct({
  ready: Schema.Boolean,
  version: Schema.String,
  queued: Schema.Int,
  failedChunks: Schema.Int,
  failedRefreshes: Schema.Int,
  attention: Schema.Array(Schema.String),
  llmRetrying: Schema.Array(LlmRetrying),
  llmConfigured: Schema.Boolean,
  purgeState: PurgeState,
  lastSweepAt: Schema.NullOr(Schema.String),
  lastBackupAt: Schema.NullOr(Schema.String),
})
export type MemoryHealth = typeof MemoryHealth.Type

export const MemoryCounts = Schema.Struct({
  live: Schema.Int,
  ended: Schema.Int,
  retracted: Schema.Int,
  superseded: Schema.Int,
  forgetting: Schema.Int,
  kept: Schema.Int,
  turns: Schema.Int,
  documents: Schema.Int,
})
export type MemoryCounts = typeof MemoryCounts.Type

export const MemoryMentalModel = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  question: Schema.String,
  entity: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
  answer: Schema.NullOr(Schema.String),
  cites: Schema.Array(Schema.String),
  lastRefreshedAt: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(Schema.String),
  lastErrorAt: Schema.NullOr(Schema.String),
})
export type MemoryMentalModel = typeof MemoryMentalModel.Type

export const MemoryKind = Schema.Literals([
  "fact",
  "event",
  "state",
  "task",
  "recurring",
])
export type MemoryKind = typeof MemoryKind.Type

export const MemoryStatus = Schema.Literals([
  "live",
  "superseded",
  "ended",
  "retracted",
  "forgetting",
])
export type MemoryStatus = typeof MemoryStatus.Type

export const MemorySourceKind = Schema.Literals(["turn", "document"])
export type MemorySourceKind = typeof MemorySourceKind.Type

export const MemorySignificance = Schema.Struct({
  extracted: Schema.String,
  owner: Schema.NullOr(Schema.String),
  effective: Schema.String,
  value: Schema.Finite,
})
export type MemorySignificance = typeof MemorySignificance.Type

export const RawMemoryItem = Schema.Struct({
  id: Schema.String,
  sentence: Schema.String,
  kind: MemoryKind,
  phase: Schema.String,
  status: MemoryStatus,
  significance: MemorySignificance,
  observedAt: Schema.String,
  createdAt: Schema.String,
  source: Schema.String,
  sourceKind: MemorySourceKind,
  documentId: Schema.NullOr(Schema.String),
  sessionId: Schema.NullOr(Schema.String),
  supersededBy: Schema.NullOr(Schema.String),
  endedBy: Schema.NullOr(Schema.String),
  strength: Schema.NullOr(Schema.Finite),
  recallable: Schema.Boolean,
})
export type RawMemoryItem = typeof RawMemoryItem.Type

export const RawMemoryDocument = Schema.Struct({
  id: Schema.String,
  documentId: Schema.String,
  observedAt: Schema.String,
  ingestedAt: Schema.String,
  chunks: Schema.Int,
  queued: Schema.Int,
  failed: Schema.Int,
  memories: Schema.Int,
  gone: Schema.NullOr(Schema.String),
})
export type RawMemoryDocument = typeof RawMemoryDocument.Type

export const RawMemorySnapshot = Schema.Struct({
  version: Schema.Literal(1),
  bank: Schema.String,
  syncedAt: Schema.Finite,
  health: MemoryHealth,
  counts: MemoryCounts,
  models: Schema.Array(MemoryMentalModel),
  memories: Schema.Array(RawMemoryItem),
  documents: Schema.Array(RawMemoryDocument),
})
export type RawMemorySnapshot = typeof RawMemorySnapshot.Type

const CommandMeta = {
  id: Schema.NonEmptyString,
  createdAt: Schema.Finite,
}

export const MemoryCommand = Schema.TaggedUnion({
  AddMemory: {
    ...CommandMeta,
    documentId: Schema.NonEmptyString,
    text: Schema.NonEmptyString,
    referenceDate: Schema.String,
    project: Schema.NullOr(Schema.String),
  },
  KeepMemory: { ...CommandMeta, memoryId: Schema.NonEmptyString },
  UnkeepMemory: { ...CommandMeta, memoryId: Schema.NonEmptyString },
  RetractMemory: { ...CommandMeta, memoryId: Schema.NonEmptyString },
  EndMemory: { ...CommandMeta, memoryId: Schema.NonEmptyString },
  ReopenMemory: { ...CommandMeta, memoryId: Schema.NonEmptyString },
  ForgetMemory: { ...CommandMeta, memoryId: Schema.NonEmptyString },
  SyncNote: {
    ...CommandMeta,
    noteId: Schema.NonEmptyString,
    title: Schema.String,
    body: Schema.String,
    project: Schema.NullOr(Schema.String),
    updatedAt: Schema.Finite,
  },
  UnsyncNote: { ...CommandMeta, noteId: Schema.NonEmptyString },
})
export type MemoryCommand = typeof MemoryCommand.Type

export const MemoryCommandKind = Schema.Literals([
  "AddMemory",
  "KeepMemory",
  "UnkeepMemory",
  "RetractMemory",
  "EndMemory",
  "ReopenMemory",
  "ForgetMemory",
  "SyncNote",
  "UnsyncNote",
])
export type MemoryCommandKind = typeof MemoryCommandKind.Type

export const MemoryCommandEnvelope = Schema.Struct({
  version: Schema.Literal(1),
  commands: Schema.Array(MemoryCommand),
})
export type MemoryCommandEnvelope = typeof MemoryCommandEnvelope.Type

export const MemoryCommandResult = Schema.Struct({
  id: Schema.NonEmptyString,
  status: Schema.Literals(["applied", "failed"]),
  finishedAt: Schema.Finite,
  error: Schema.NullOr(Schema.String),
})
export type MemoryCommandResult = typeof MemoryCommandResult.Type

export const MemoryResultEnvelope = Schema.Struct({
  version: Schema.Literal(1),
  results: Schema.Array(MemoryCommandResult),
})
export type MemoryResultEnvelope = typeof MemoryResultEnvelope.Type

export const MemoryFreshness = Schema.Literals(["fresh", "stale"])
export type MemoryFreshness = typeof MemoryFreshness.Type

export const EnrichedMemoryItem = Schema.Struct({
  ...RawMemoryItem.fields,
  sourceNoteId: Schema.NullOr(Schema.String),
  sourceNoteTitle: Schema.NullOr(Schema.String),
  project: Schema.NullOr(Schema.String),
})
export type EnrichedMemoryItem = typeof EnrichedMemoryItem.Type

export const SyncedNotePending = Schema.Literals(["sync", "unsync"])
export type SyncedNotePending = typeof SyncedNotePending.Type

export const SyncedNoteStatus = Schema.Struct({
  noteId: Schema.String,
  documentId: Schema.String,
  chunks: Schema.Int,
  queued: Schema.Int,
  failed: Schema.Int,
  memories: Schema.Int,
  syncedAt: Schema.String,
  pending: Schema.NullOr(SyncedNotePending),
})
export type SyncedNoteStatus = typeof SyncedNoteStatus.Type

export const PendingCommandSummary = Schema.Struct({
  id: Schema.String,
  kind: MemoryCommandKind,
  targetId: Schema.String,
  createdAt: Schema.Finite,
})
export type PendingCommandSummary = typeof PendingCommandSummary.Type

export const MemorySnapshot = Schema.Struct({
  version: Schema.Literal(1),
  bank: Schema.String,
  syncedAt: Schema.Finite,
  now: Schema.Finite,
  freshness: MemoryFreshness,
  health: MemoryHealth,
  counts: MemoryCounts,
  models: Schema.Array(MemoryMentalModel),
  memories: Schema.Array(EnrichedMemoryItem),
  documents: Schema.Array(RawMemoryDocument),
  knownProjects: Schema.Array(Schema.String),
  syncedNotes: Schema.Array(SyncedNoteStatus),
  pendingCommands: Schema.Array(PendingCommandSummary),
  recentResults: Schema.Array(MemoryCommandResult),
})
export type MemorySnapshot = typeof MemorySnapshot.Type

export const IsoDate = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/),
  Schema.makeFilter((value) => {
    const parsed = DateTime.make(value)
    return (
      Option.isSome(parsed) && DateTime.formatIsoDateUtc(parsed.value) === value
    )
  }),
)

export const AddMemoryInput = Schema.Struct({
  text: Schema.String.check(
    Schema.isBetweenLength(1, 16000),
    Schema.isTrimmed(),
  ),
  project: Schema.NullOr(WorkspaceIdentifier),
  referenceDate: Schema.optionalKey(IsoDate),
})
export type AddMemoryInput = typeof AddMemoryInput.Type

export const MemoryActionKind = Schema.Literals([
  "keep",
  "unkeep",
  "retract",
  "end",
  "reopen",
  "forget",
])
export type MemoryActionKind = typeof MemoryActionKind.Type

export const MemoryActionInput = Schema.Struct({
  memoryId: Schema.String.check(
    Schema.isBetweenLength(1, 256),
    Schema.isTrimmed(),
  ),
  action: MemoryActionKind,
})
export type MemoryActionInput = typeof MemoryActionInput.Type

export const NoteTargetInput = Schema.Struct({
  noteId: WorkspaceIdentifier,
})
export type NoteTargetInput = typeof NoteTargetInput.Type

export const CommandAccepted = Schema.Struct({
  commandId: Schema.NonEmptyString,
  status: Schema.Literal("queued"),
})
export type CommandAccepted = typeof CommandAccepted.Type

export class MemoryProjectionError extends Schema.TaggedError<MemoryProjectionError>()(
  "MemoryProjectionError",
  {
    reason: Schema.Literals([
      "not_configured",
      "unavailable",
      "invalid_input",
      "not_found",
      "conflict",
      "capacity",
    ]),
  },
) {}
