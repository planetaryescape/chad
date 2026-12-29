import { Schema } from "effect"

export class ExecutionError extends Schema.TaggedError<ExecutionError>()(
  "ExecutionError",
  {
    reason: Schema.Literals([
      "NotFound",
      "Forbidden",
      "WrongMachine",
      "StaleIncarnation",
      "RevisionConflict",
      "AttemptConflict",
      "UnresolvedAttempt",
      "UnavailableCapability",
      "MachineDraining",
      "RequestConflict",
      "SequenceConflict",
      "SessionEnded",
      "InvalidTransition",
      "InvalidInput",
    ]),
  },
) {}

export class ExecutionStorageError extends Schema.TaggedError<ExecutionStorageError>()(
  "ExecutionStorageError",
  {
    reason: Schema.Literals(["Unavailable", "CorruptData"]),
  },
) {}

export type Failure = ExecutionError | ExecutionStorageError
