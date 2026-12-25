import { Operation, Priority, type Todo } from "#domain/todo"
import { Schema } from "effect"

export const identifierPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/

export const isValidIdentifier = (value: string) =>
  identifierPattern.test(value.trim())

export const slugifyId = (title: string) =>
  title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._:-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+$/g, "")
    .slice(0, 64)

export const Draft = Schema.Struct({
  id: Schema.String,
  idTouched: Schema.Boolean,
  title: Schema.String,
  description: Schema.String,
  project: Schema.String,
  priority: Priority,
  expectedRevision: Schema.NullOr(Schema.Natural),
})
export type Draft = typeof Draft.Type

export const emptyDraft = (): Draft => ({
  id: "",
  idTouched: false,
  title: "",
  description: "",
  project: "",
  priority: 0,
  expectedRevision: null,
})

export const editDraft = (task: Todo): Draft => ({
  id: task.id,
  idTouched: true,
  title: task.title,
  description: task.description,
  project: task.project ?? "",
  priority: task.priority,
  expectedRevision: task.revision,
})

export const isDraftValid = (draft: Draft) =>
  isValidIdentifier(draft.id) &&
  draft.title.trim() !== "" &&
  (draft.project.trim() === "" || isValidIdentifier(draft.project))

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
