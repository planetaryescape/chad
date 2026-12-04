import { Operation, type Note } from "#domain/note"
import { Schema } from "effect"

export const Draft = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  body: Schema.String,
  project: Schema.String,
  expectedRevision: Schema.NullOr(Schema.Natural),
})
export type Draft = typeof Draft.Type
export const emptyDraft = (): Draft => ({
  id: "",
  title: "",
  body: "",
  project: "",
  expectedRevision: null,
})
export const editDraft = (note: Note): Draft => ({
  id: note.id,
  title: note.title,
  body: note.body,
  project: note.project ?? "",
  expectedRevision: note.revision,
})
export const operationOf = (draft: Draft): Operation => {
  const content = {
    id: draft.id.trim(),
    title: draft.title.trim(),
    body: draft.body,
    project: draft.project.trim() || null,
  }
  if (draft.expectedRevision === null) return Operation.Capture(content)
  return Operation.Edit({
    ...content,
    expectedRevision: draft.expectedRevision,
  })
}
