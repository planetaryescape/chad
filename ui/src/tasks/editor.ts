import { Priority } from "#domain/todo"
import type { Html } from "@effect/ui/html"
import { Option, Schema } from "effect"
import { priorityLabel } from "./board-model.ts"
import {
  isDraftValid,
  isValidIdentifier,
  slugifyId,
  type Draft,
} from "./draft.ts"

export const TaskEditor = <M>(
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
    .class("task-editor")
    .attr("aria-label", editing ? "Edit task" : "Capture task")
    .on("submit", options.onSubmit)
    .children(
      h.h2.children(editing ? "Edit task" : "Capture task"),
      h.p
        .class("muted")
        .children("Saving a task or changing its status never starts work."),
      h.label.children(
        h.span.children("Title"),
        h.input
          .attr("name", "title")
          .attr("aria-label", "Title")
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
        h.span.children("Task ID"),
        h.input
          .attr("name", "id")
          .attr("aria-label", "Task ID")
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
                "Auto-filled from title, or enter your own unique stable ID.",
              ),
      h.label.children(
        h.span.children("Description"),
        h.textarea
          .attr("name", "description")
          .attr("aria-label", "Description")
          .attr("rows", "4")
          .attr("maxlength", "16000")
          .value(draft.description)
          .disabled(disabled)
          .on("input", ({ value }) =>
            options.onDraft({ ...draft, description: value }),
          ),
      ),
      h.div.class("editor-fields").children(
        h.label.children(
          h.span.children("Project"),
          h.input
            .attr("name", "project")
            .attr("aria-label", "Project")
            .attr("maxlength", "128")
            .attr("aria-invalid", String(projectInvalid))
            .value(draft.project)
            .disabled(disabled)
            .on("input", ({ value }) =>
              options.onDraft({ ...draft, project: value }),
            ),
        ),
        h.label.children(
          h.span.children("Priority"),
          h.select
            .attr("name", "priority")
            .attr("aria-label", "Priority")
            .value(String(draft.priority))
            .disabled(disabled)
            .on("change", ({ value }) =>
              options.onDraft({
                ...draft,
                priority: Option.getOrElse(
                  Schema.decodeUnknownOption(Priority)(Number(value)),
                  () => draft.priority,
                ),
              }),
            )
            .children(
              ([0, 1, 2, 3] as const).map((priority) =>
                h.option
                  .key(String(priority))
                  .attr("value", String(priority))
                  .children(`${priority} — ${priorityLabel[priority]}`),
              ),
            ),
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
          .children(editing ? "Save changes" : "Capture"),
        h.button
          .attr("type", "button")
          .disabled(disabled)
          .on("click", options.onClose)
          .children("Close editor"),
      ),
    )
}
