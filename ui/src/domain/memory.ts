import { Schema } from "effect"

export const MemoryFreshness = Schema.Literals(["fresh", "stale"])
export type MemoryFreshness = typeof MemoryFreshness.Type

export const PurgeState = Schema.Literals(["unchecked", "running", "paused"])
export type PurgeState = typeof PurgeState.Type

export const MemoryKind = Schema.Literals([
  "fact",
  "event",
  "state",
  "task",
  "recurring",
])
export type MemoryKind = typeof MemoryKind.Type

export const MemoryKindFilter = Schema.Literals([
  "all",
  "fact",
  "event",
  "state",
  "task",
  "recurring",
])
export type MemoryKindFilter = typeof MemoryKindFilter.Type

export const MemoryStatus = Schema.Literals([
  "live",
  "superseded",
  "ended",
  "retracted",
  "forgetting",
])
export type MemoryStatus = typeof MemoryStatus.Type

export const MemoryStatusFilter = Schema.Literals([
  "live",
  "ended",
  "retracted",
  "superseded",
  "all",
])
export type MemoryStatusFilter = typeof MemoryStatusFilter.Type

export const MemorySourceKind = Schema.Literals(["turn", "document"])
export type MemorySourceKind = typeof MemorySourceKind.Type

export const MemoryAction = Schema.Literals([
  "keep",
  "unkeep",
  "retract",
  "end",
  "reopen",
  "forget",
])
export type MemoryAction = typeof MemoryAction.Type

export const MemoryNotePending = Schema.Literals(["sync", "unsync"])
export type MemoryNotePending = typeof MemoryNotePending.Type

export const MemoryCommandAckStatus = Schema.Literals(["queued", "applied"])
export type MemoryCommandAckStatus = typeof MemoryCommandAckStatus.Type

export const MemoryCommandAck = Schema.Struct({
  commandId: Schema.String,
  status: MemoryCommandAckStatus,
})
export type MemoryCommandAck = typeof MemoryCommandAck.Type

export const LlmRetry = Schema.Struct({
  caller: Schema.String,
  since: Schema.String,
  attempts: Schema.Number,
  error: Schema.String,
})
export type LlmRetry = typeof LlmRetry.Type

export const MemoryHealth = Schema.Struct({
  ready: Schema.Boolean,
  version: Schema.String,
  queued: Schema.Number,
  failedChunks: Schema.Number,
  failedRefreshes: Schema.Number,
  attention: Schema.Array(Schema.String),
  llmRetrying: Schema.Array(LlmRetry),
  llmConfigured: Schema.Boolean,
  purgeState: PurgeState,
  lastSweepAt: Schema.NullOr(Schema.String),
  lastBackupAt: Schema.NullOr(Schema.String),
})
export type MemoryHealth = typeof MemoryHealth.Type

export const MemoryCounts = Schema.Struct({
  live: Schema.Number,
  ended: Schema.Number,
  retracted: Schema.Number,
  superseded: Schema.Number,
  forgetting: Schema.Number,
  kept: Schema.Number,
  turns: Schema.Number,
  documents: Schema.Number,
})
export type MemoryCounts = typeof MemoryCounts.Type

export const MentalModel = Schema.Struct({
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
export type MentalModel = typeof MentalModel.Type

export const MemorySignificance = Schema.Struct({
  extracted: Schema.String,
  owner: Schema.NullOr(Schema.String),
  effective: Schema.String,
  value: Schema.Number,
})
export type MemorySignificance = typeof MemorySignificance.Type

export const MemoryItem = Schema.Struct({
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
  strength: Schema.NullOr(Schema.Number),
  recallable: Schema.Boolean,
  project: Schema.NullOr(Schema.String),
  sourceNoteId: Schema.NullOr(Schema.String),
  sourceNoteTitle: Schema.NullOr(Schema.String),
})
export type MemoryItem = typeof MemoryItem.Type

export const SyncedNote = Schema.Struct({
  noteId: Schema.String,
  documentId: Schema.String,
  chunks: Schema.Number,
  queued: Schema.Number,
  failed: Schema.Number,
  memories: Schema.Number,
  syncedAt: Schema.String,
  pending: Schema.NullOr(MemoryNotePending),
})
export type SyncedNote = typeof SyncedNote.Type

export const PendingMemoryCommand = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  targetId: Schema.NullOr(Schema.String),
  createdAt: Schema.Number,
})
export type PendingMemoryCommand = typeof PendingMemoryCommand.Type

export const MemoryCommandResult = Schema.Struct({
  id: Schema.String,
  status: Schema.Literals(["applied", "failed"]),
  finishedAt: Schema.Number,
  error: Schema.NullOr(Schema.String),
})
export type MemoryCommandResult = typeof MemoryCommandResult.Type

export const MemorySnapshot = Schema.Struct({
  bank: Schema.String,
  now: Schema.Number,
  syncedAt: Schema.Number,
  freshness: MemoryFreshness,
  health: MemoryHealth,
  counts: MemoryCounts,
  models: Schema.Array(MentalModel),
  memories: Schema.Array(MemoryItem),
  syncedNotes: Schema.Array(SyncedNote),
  knownProjects: Schema.Array(Schema.String),
  pendingCommands: Schema.Array(PendingMemoryCommand),
  recentResults: Schema.Array(MemoryCommandResult),
})
export type MemorySnapshot = typeof MemorySnapshot.Type

export const AddMemoryInput = Schema.Struct({
  text: Schema.String,
  project: Schema.NullOr(Schema.String),
  referenceDate: Schema.optionalKey(Schema.String),
})
export type AddMemoryInput = typeof AddMemoryInput.Type

export const MemoryMutationReason = Schema.Literals([
  "not_configured",
  "unauthorized",
  "invalid_input",
  "unavailable",
  "unknown",
])
export type MemoryMutationReason = typeof MemoryMutationReason.Type

export class MemoryMutationError extends Schema.TaggedError<MemoryMutationError>()(
  "MemoryMutationError",
  {
    reason: MemoryMutationReason,
    detail: Schema.optionalKey(Schema.String),
  },
) {}

export const memoryMutationFailureText = (
  error: MemoryMutationError,
): string => {
  if (error.detail !== undefined && error.detail.trim() !== "") {
    return error.detail
  }
  switch (error.reason) {
    case "not_configured":
      return "Asphodel Memory is not configured on this server."
    case "unauthorized":
      return "Access was refused. Check the private dashboard connection."
    case "invalid_input":
      return "The memory request was rejected. Check the input and try again."
    case "unavailable":
      return "Memory could not be reached. Refresh and try again."
    case "unknown":
      return "Memory could not confirm this change. Refresh to inspect the latest state."
  }
}

export const memoryKindLabel: Record<MemoryKind, string> = {
  fact: "Fact",
  event: "Event",
  state: "State",
  task: "Task",
  recurring: "Recurring",
}

export const memoryStatusLabel: Record<MemoryStatus, string> = {
  live: "Live",
  ended: "Ended",
  retracted: "Retracted",
  superseded: "Superseded",
  forgetting: "Forgetting",
}
