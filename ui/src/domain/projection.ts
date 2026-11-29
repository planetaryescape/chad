import { Schema } from "effect"

export const ReadFailure = Schema.Literals([
  "not_configured",
  "unauthorized",
  "unavailable",
  "invalid_response",
])
export type ReadFailure = typeof ReadFailure.Type

export class ProjectionError extends Schema.TaggedError<ProjectionError>()(
  "ProjectionError",
  { reason: ReadFailure },
) {}
