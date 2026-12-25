import type { Html } from "@effect/ui/html"
import {
  isDraftValid,
  isValidIdentifier,
  slugifyId,
  type Draft,
} from "./draft.ts"

export const NoteEditor = <M>(
  h: Html.H<M>,
  options: {
    readonly draft: Draft
    readonly disabled: boolean
    readonly onDraft: (draft: Draft) => M
    readonly onSubmit: M
    readonly onClose: M
  },
) => {
  const { draft, disabled } = options
  const editing = draft.expectedRevision !== null
  const idInvalid = draft.id.trim() !== "" && !isValidIdentifier(draft.id)
  const projectInvalid =
    draft.project.trim() !== "" && !isValidIdentifier(draft.project)
  return h.form
    .class("note-editor")
    .attr("aria-label", "Note editor")
    .on("submit", options.onSubmit)
    .children(
      h.h2.children(editing ? "Edit note" : "Capture note"),
      h.label.children(
        h.span.children("Note title"),
        h.input
          .attr("aria-label", "Note title")
          .attr("required", "")
          .attr("maxlength", "300")
          .value(draft.title)
          .disabled(disabled)
          .on("input", ({ value }) =>
            options.onDraft({
              ...draft,
              title: value,
              id: !editing && !draft.idTouched ? slugifyId(value) : draft.id,
            }),
          ),
      ),
      h.label.children(
        h.span.children("Note ID"),
        h.input
          .attr("aria-label", "Note ID")
          .attr("required", "")
          .attr("maxlength", "128")
          .attr("aria-invalid", String(idInvalid))
          .value(draft.id)
          .disabled(disabled || editing)
          .on("input", ({ value }) =>
            options.onDraft({ ...draft, id: value, idTouched: true }),
          ),
      ),
      idInvalid
        ? h.p
            .class("field-hint is-error")
            .children(
              "Start with a letter or digit; use letters, digits, ., _, : or -.",
            )
        : !editing &&
            h.p
              .class("muted")
              .children(
                "Auto-filled from title, or enter a unique stable ID. Saving never starts work.",
              ),
      h.label.children(
        h.span.children("Markdown body"),
        h.textarea
          .attr("aria-label", "Markdown body")
          .attr("rows", "12")
          .attr("maxlength", "16000")
          .value(draft.body)
          .disabled(disabled)
          .on("input", ({ value }) =>
            options.onDraft({ ...draft, body: value }),
          ),
      ),
      h.label.children(
        h.span.children("Note project"),
        h.input
          .attr("aria-label", "Note project")
          .attr("maxlength", "128")
          .attr("aria-invalid", String(projectInvalid))
          .value(draft.project)
          .disabled(disabled)
          .on("input", ({ value }) =>
            options.onDraft({ ...draft, project: value }),
          ),
      ),
      projectInvalid &&
        h.p
          .class("field-hint is-error")
          .children(
            "Project must start with a letter or digit and use only letters, digits, ., _, : or -.",
          ),
      h.div.class("actions").children(
        h.button
          .attr("type", "submit")
          .class("primary")
          .disabled(disabled || !isDraftValid(draft))
          .children(editing ? "Save note changes" : "Capture note"),
        h.button
          .attr("type", "button")
          .disabled(disabled)
          .on("click", options.onClose)
          .children("Close note editor"),
      ),
    )
}
