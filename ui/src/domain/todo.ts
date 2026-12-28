import { Query, UiSchema } from "@effect/ui"
import { Schema } from "effect"

export const Priority = Schema.Literals([0, 1, 2, 3])
export const ActiveStatus = Schema.Literals(["todo", "in_progress", "waiting"])
export const Status = Schema.Literals([
  "todo",
  "in_progress",
  "waiting",
  "done",
  "cancelled",
])
export type Status = typeof Status.Type
export const TaskListState = Schema.Literals(["all", "open", "closed"])
export type TaskListState = typeof TaskListState.Type
export const TaskLayout = Schema.Literals(["board", "list"])
export type TaskLayout = typeof TaskLayout.Type

export const TodoFilters = Schema.Struct({
  query: Schema.String,
  project: Schema.String,
  state: TaskListState,
  after: Schema.NullOr(Schema.String),
})
export type TodoFilters = typeof TodoFilters.Type

export const Source = Schema.Struct({
  kind: Schema.String,
  externalId: Schema.String,
  uri: Schema.NullOr(Schema.String),
  excerpt: Schema.String,
  attachmentIds: Schema.Array(Schema.String),
})

export const editableFields = {
  title: Schema.String,
  description: Schema.String,
  project: Schema.NullOr(Schema.String),
  priority: Priority,
}
export const targetFields = {
  id: Schema.String,
  expectedRevision: Schema.Natural,
}

export const Todo = Schema.Struct({
  id: Schema.String,
  ...editableFields,
  due: Schema.NullOr(Schema.Number),
  repeat: Schema.NullOr(Schema.Literals(["daily", "weekly", "monthly"])),
  status: Status,
  revision: Schema.Natural,
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
  sources: Schema.Array(Source),
})
export type Todo = typeof Todo.Type

export const TodoPage = Schema.Struct({
  tasks: Schema.Array(Todo),
  next: Schema.NullOr(Schema.String),
})
export type TodoPage = typeof TodoPage.Type

export const TriageChange = UiSchema.TaggedEnum({
  Edit: { ...targetFields, ...editableFields },
  SetStatus: { ...targetFields, status: ActiveStatus },
  Complete: targetFields,
  Cancel: targetFields,
})
export type TriageChange = typeof TriageChange.Type

export const Operation = UiSchema.TaggedEnum({
  Capture: {
    id: Schema.String,
    ...editableFields,
    sources: Schema.Array(Source),
  },
  Edit: { ...targetFields, ...editableFields },
  SetStatus: { ...targetFields, status: ActiveStatus },
  Complete: targetFields,
  Cancel: targetFields,
  Triage: { changes: Schema.Array(TriageChange) },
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
  error: Schema.Struct({
    reason: Schema.Literals([
      "invalid_input",
      "not_found",
      "conflict",
      "invalid_transition",
      "capacity",
      "storage",
      "corrupt_store",
    ]),
  }),
})

export class TodosError extends Schema.TaggedError<TodosError>()("TodosError", {
  reason: FailureReason,
}) {}

export const TodosTag = Query.Tag("chad/todos")

export const failureText: Record<FailureReason, string> = {
  invalid_input: "The server rejected these values. Review the task fields.",
  not_found:
    "This task no longer exists. Refresh before making another change.",
  conflict:
    "This task changed elsewhere. Your draft is preserved. Refresh, then reopen the latest task before saving.",
  invalid_transition:
    "This status change is not allowed. Refresh to inspect the saved status.",
  capacity: "The task store is at capacity. Nothing was retried.",
  storage:
    "The task store could not confirm the change. Refresh and inspect saved tasks before trying again.",
  corrupt_store:
    "The task store needs repair. Do not assume the requested change was saved.",
  unknown:
    "The outcome is unknown. Nothing was retried. Refresh and inspect saved tasks before taking another action.",
}
