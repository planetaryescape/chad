import { UiSchema } from "@effect/ui"
import { Schema } from "effect"

const Identifier = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/),
)
const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const content = {
  title: Schema.String.check(
    Schema.isBetweenLength(1, 300),
    Schema.isTrimmed(),
  ),
  body: Schema.String.check(Schema.isMaxLength(16000)),
  project: Schema.NullOr(Identifier),
}
const metadata = {
  id: Identifier,
  title: content.title,
  project: content.project,
  state: Schema.Literals(["active", "archived"]),
  revision: Revision,
  createdAt: Schema.Natural,
  updatedAt: Schema.Natural,
}
export const Note = Schema.Struct({ ...metadata, body: content.body })
export type Note = typeof Note.Type
export const Summary = Schema.Struct({
  ...metadata,
  excerpt: Schema.String.check(Schema.isMaxLength(240)),
})
export const Page = Schema.Struct({
  notes: Schema.Array(Summary),
  next: Schema.NullOr(Identifier),
})
export type Page = typeof Page.Type
export const FilterState = Schema.Literals(["active", "archived", "all"])
export const Filters = {
  query: Schema.String,
  project: Schema.String,
  state: FilterState,
  after: Schema.NullOr(Schema.String),
}
export const List = Schema.Struct(Filters)
export type List = typeof List.Type
const target = { id: Identifier, expectedRevision: Revision }
export const Operation = UiSchema.TaggedEnum({
  Capture: { id: Identifier, ...content },
  Edit: { ...target, ...content },
  Archive: target,
  Restore: target,
})
export type Operation = typeof Operation.Type
export const FailureReason = Schema.Literals([
  "invalid_input",
  "not_found",
  "conflict",
  "invalid_transition",
  "capacity",
  "storage",
  "corrupt_store",
  "unknown",
])
export type FailureReason = typeof FailureReason.Type
export const ErrorEnvelope = Schema.Struct({
  error: Schema.Struct({ reason: FailureReason }),
})
export class NotesError extends Schema.TaggedError<NotesError>()("NotesError", {
  reason: FailureReason,
}) {}
export const failureText: Record<FailureReason, string> = {
  invalid_input: "The server rejected these values. Review the note fields.",
  not_found: "This note was not found. Refresh before making another change.",
  conflict:
    "This note changed elsewhere. Your draft is preserved. Refresh and reopen the saved note before editing again.",
  invalid_transition:
    "This archive or restore is no longer valid. Refresh to inspect the saved note.",
  capacity: "The notes store is at capacity. Nothing was retried.",
  storage:
    "The notes store could not confirm the change. Refresh and inspect saved notes before trying again.",
  corrupt_store:
    "The notes store needs repair. Do not assume the requested change was saved.",
  unknown:
    "The outcome is unknown. Nothing was retried. Refresh and inspect saved notes before taking another action.",
}
