import type { Html } from "@effect/ui/html"
import { AppAutocomplete } from "../components/kit.ts"
import { isValidIdentifier } from "../notes/draft.ts"

const isoDatePattern = /^\d{4}-\d{2}-\d{2}$/

export const isAddMemoryProjectValid = (project: string) =>
  project.trim() === "" || isValidIdentifier(project)

export const isAddMemoryDateValid = (date: string) =>
  date.trim() === "" || isoDatePattern.test(date.trim())

export const isAddMemoryValid = (options: {
  readonly text: string
  readonly project: string
  readonly date: string
}) => {
  const trimmed = options.text.trim()
  return (
    trimmed.length >= 1 &&
    trimmed.length <= 16000 &&
    isAddMemoryProjectValid(options.project) &&
    isAddMemoryDateValid(options.date)
  )
}

export const AddMemoryForm = <M>(
  h: Html.H<M>,
  options: {
    readonly text: string
    readonly project: string
    readonly date: string
    readonly knownProjects: ReadonlyArray<string>
    readonly submitting: boolean
    readonly onText: (text: string) => M
    readonly onProject: (project: string) => M
    readonly onDate: (date: string) => M
    readonly onSubmit: M
    readonly onClose: M
  },
) => {
  const trimmedLength = options.text.trim().length
  const projectValid = isAddMemoryProjectValid(options.project)
  const dateValid = isAddMemoryDateValid(options.date)
  const valid = isAddMemoryValid({
    text: options.text,
    project: options.project,
    date: options.date,
  })
  const projectItems = options.knownProjects.map((project) => ({
    value: project,
    label: project,
  }))

  return h.form
    .class("memory-add-form")
    .attr("aria-label", "Add memory")
    .on("submit", options.onSubmit)
    .children(
      h.div
        .class("memory-add-header")
        .children(
          h.h2.children("Add memory"),
          h.button
            .attr("type", "button")
            .class("note-close")
            .disabled(options.submitting)
            .on("click", options.onClose)
            .children("Close"),
        ),
      h.label.children(
        h.span.children("Memory text"),
        h.textarea
          .attr("aria-label", "Memory text")
          .attr("rows", "4")
          .attr("maxlength", "16000")
          .attr("required", "")
          .attr(
            "placeholder",
            "Record a durable fact, preference, event, or decision…",
          )
          .value(options.text)
          .disabled(options.submitting)
          .on("input", ({ value }) => options.onText(value)),
      ),
      h.p
        .class("field-hint")
        .children(`${trimmedLength.toLocaleString()} / 16,000 characters`),
      h.div.class("memory-add-fields").children(
        h.div.class("memory-add-field").children(
          AppAutocomplete(h, {
            key: "memory-add-project",
            props: {
              label: "Project (optional)",
              ariaLabel: "Memory project",
              placeholder: "No project",
              emptyText:
                "No known project matches — press Save to use as typed",
              maxLength: 128,
              invalid: !projectValid,
              value: options.project,
              items: projectItems,
              disabled: options.submitting,
            },
            onEmit: {
              Updated: ({ value }) => options.onProject(value),
            },
          }),
          !projectValid &&
            h.p
              .class("field-hint is-error")
              .attr("role", "status")
              .children(
                "Project must start with a letter or digit and use only letters, digits, ., _, : or -.",
              ),
        ),
        h.label.class("memory-add-field").children(
          h.span.children("Reference date (optional)"),
          h.input
            .attr("type", "date")
            .attr("aria-label", "Reference date")
            .attr("placeholder", "YYYY-MM-DD")
            .attr("aria-invalid", String(!dateValid))
            .value(options.date)
            .disabled(options.submitting)
            .on("input", ({ value }) => options.onDate(value)),
          !dateValid &&
            h.p
              .class("field-hint is-error")
              .attr("role", "status")
              .children("Use YYYY-MM-DD format."),
        ),
      ),
      h.div.class("actions").children(
        h.button
          .attr("type", "submit")
          .class("primary")
          .disabled(!valid || options.submitting)
          .children(options.submitting ? "Saving…" : "Save memory"),
        h.button
          .attr("type", "button")
          .disabled(options.submitting)
          .on("click", options.onClose)
          .children("Cancel"),
      ),
    )
}
