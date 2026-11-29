import { Operation, Priority, type Todo } from "#domain/todo"
import { Schema } from "effect"

export const Draft = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  description: Schema.String,
  project: Schema.String,
  priority: Priority,
  expectedRevision: Schema.NullOr(Schema.Natural),
})
export type Draft = typeof Draft.Type

export const emptyDraft = (): Draft => ({
  id: "",
  title: "",
  description: "",
  project: "",
  priority: 0,
  expectedRevision: null,
})

export const editDraft = (task: Todo): Draft => ({
  id: task.id,
  title: task.title,
  description: task.description,
  project: task.project ?? "",
  priority: task.priority,
  expectedRevision: task.revision,
})

export const draftOperation = (draft: Draft): Operation => {
  const fields = {
    id: draft.id.trim(),
    title: draft.title.trim(),
    description: draft.description,
    project: draft.project.trim() || null,
    priority: draft.priority,
  }
  if (draft.expectedRevision === null) {
    return Operation.Capture({ ...fields, sources: [] })
  }
  return Operation.Edit({ ...fields, expectedRevision: draft.expectedRevision })
}
