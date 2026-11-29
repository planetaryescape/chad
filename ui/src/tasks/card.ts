import type { Todo } from "#domain/todo"
import type { Html } from "@effect/ui/html"
import { excerpt, isActive } from "./board-model.ts"

export const TaskCard = <M>(
  h: Html.H<M>,
  options: {
    readonly task: Todo
    readonly selected: boolean
    readonly disabled: boolean
    readonly onSelection: (id: string) => M
    readonly onEdit: (id: string) => M
    readonly onComplete: (id: string) => M
    readonly onCancel: (id: string) => M
    readonly onStatus: (
      id: string,
      status: "todo" | "in_progress" | "waiting",
    ) => M
  },
) => {
  const { task, disabled } = options
  return h.article
    .key(task.id)
    .class("task-card")
    .children(
      h.div
        .class("card-heading")
        .children(
          h.h3.children(task.title),
          isActive(task) &&
            h.input
              .attr("type", "checkbox")
              .attr("aria-label", `Select ${task.title}`)
              .checked(options.selected)
              .disabled(disabled)
              .on("change", options.onSelection(task.id)),
        ),
      h.p.class("muted").children(excerpt(task.description)),
      h.div
        .class("task-meta")
        .children(
          h.span.children(task.project ?? "No project"),
          h.span.children(`Priority ${task.priority}`),
          h.span.children(`Revision ${task.revision}`),
        ),
      h.details.children(
        h.summary.children("Details & sources"),
        h.p
          .class("task-description")
          .children(task.description || "No description recorded."),
        h.code.children(task.id),
        task.sources.map((source) =>
          h.div
            .key(`${source.kind}:${source.externalId}`)
            .class("source")
            .children(
              source.uri !== null && /^https?:\/\//i.test(source.uri)
                ? h.a
                    .attr("href", source.uri)
                    .attr("target", "_blank")
                    .attr("rel", "noopener noreferrer")
                    .children(`${source.kind}: ${source.externalId}`)
                : h.span.children(`${source.kind}: ${source.externalId}`),
              h.p.children(source.excerpt),
              source.attachmentIds.length > 0 &&
                h.p
                  .class("muted")
                  .children(`Attachments: ${source.attachmentIds.join(", ")}`),
            ),
        ),
      ),
      h.div.class("actions").children(
        h.button
          .attr("type", "button")
          .attr("aria-label", `Edit ${task.title}`)
          .disabled(disabled)
          .on("click", options.onEdit(task.id))
          .children("Edit"),
        isActive(task) && [
          h.button
            .attr("type", "button")
            .attr("aria-label", `Complete ${task.title}`)
            .disabled(disabled)
            .on("click", options.onComplete(task.id))
            .children("Complete"),
          h.button
            .attr("type", "button")
            .attr("aria-label", `Cancel ${task.title}`)
            .disabled(disabled)
            .on("click", options.onCancel(task.id))
            .children("Cancel"),
          h.select
            .attr("aria-label", `Status for ${task.title}`)
            .value(task.status)
            .disabled(disabled)
            .on("change", ({ value }) => {
              if (value === "in_progress" || value === "waiting") {
                return options.onStatus(task.id, value)
              }
              return options.onStatus(task.id, "todo")
            })
            .children(
              h.option.attr("value", "todo").children("Backlog"),
              h.option.attr("value", "in_progress").children("In progress"),
              h.option.attr("value", "waiting").children("Waiting"),
            ),
        ],
      ),
    )
}
