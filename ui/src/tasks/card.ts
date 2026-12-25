import type { Todo } from "#domain/todo"
import type { Html } from "@effect/ui/html"
import { Timestamp } from "../components/timestamp.ts"
import {
  excerpt,
  hasExpandableDetails,
  isActive,
  priorityLabel,
} from "./board-model.ts"

const TaskSources = <M>(h: Html.H<M>, task: Todo) =>
  h.details.class("task-details").children(
    h.summary.children(
      task.sources.length > 0
        ? `Details & sources (${task.sources.length})`
        : "Full description",
    ),
    h.p
      .class("task-description")
      .children(task.description || "No description recorded."),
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
  )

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
  const active = isActive(task)
  const summary = excerpt(task.description)
  const expandable = hasExpandableDetails(task, summary)
  return h.article
    .key(task.id)
    .class(
      `task-card status-${task.status}${options.selected ? " is-selected" : ""}`,
    )
    .children(
      h.div
        .class("card-heading")
        .children(
          h.code.class("serial").attr("title", task.id).children(task.id),
          active &&
            h.input
              .attr("type", "checkbox")
              .attr("aria-label", `Select ${task.title}`)
              .checked(options.selected)
              .disabled(disabled)
              .on("change", options.onSelection(task.id)),
        ),
      h.h3.children(task.title),
      summary !== "" && h.p.class("task-excerpt").children(summary),
      h.div
        .class("task-meta")
        .children(
          h.span
            .class(task.project === null ? "project none" : "project")
            .children(task.project ?? "No project"),
          task.priority > 0 &&
            h.span
              .class(`priority p${task.priority}`)
              .attr(
                "title",
                `Priority ${task.priority} (${priorityLabel[task.priority]})`,
              )
              .children(`P${task.priority} · ${priorityLabel[task.priority]}`),
          h.span.class("task-updated").children(Timestamp(h, task.updatedAt)),
          h.span
            .class("revision")
            .attr("title", `Revision ${task.revision}`)
            .children(`r${task.revision}`),
        ),
      expandable && TaskSources(h, task),
      active &&
        h.div.class("actions card-actions").children(
          h.button
            .attr("type", "button")
            .attr("aria-label", `Edit ${task.title}`)
            .disabled(disabled)
            .on("click", options.onEdit(task.id))
            .children("Edit"),
          h.button
            .attr("type", "button")
            .class("complete")
            .attr("aria-label", `Complete ${task.title}`)
            .disabled(disabled)
            .on("click", options.onComplete(task.id))
            .children("Complete"),
          h.button
            .attr("type", "button")
            .class("cancel")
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
        ),
    )
}
