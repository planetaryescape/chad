import { Operation, type Note } from "#domain/note"
import { Schema } from "effect"
import { isValidIdentifier, slugifyId } from "../tasks/draft.ts"

export { isValidIdentifier, slugifyId }

export const Draft = Schema.Struct({
  id: Schema.String,
  idTouched: Schema.Boolean,
  title: Schema.String,
  body: Schema.String,
  project: Schema.String,
  expectedRevision: Schema.NullOr(Schema.Natural),
})
export type Draft = typeof Draft.Type

export const emptyDraft = (): Draft => ({
  id: "",
  idTouched: false,
  title: "",
  body: "",
  project: "",
  expectedRevision: null,
})

export const editDraft = (note: Note): Draft => ({
  id: note.id,
  idTouched: true,
  title: note.title,
  body: note.body,
  project: note.project ?? "",
  expectedRevision: note.revision,
})

export const isDraftValid = (draft: Draft) =>
  isValidIdentifier(draft.id) &&
  draft.title.trim() !== "" &&
  (draft.project.trim() === "" || isValidIdentifier(draft.project))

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
