import type { Todo } from "#domain/todo"
import type { Html } from "@effect/ui/html"
import { AppCheckbox, AppSelect } from "../components/kit.ts"
import { CompactDate, DueDate, Timestamp } from "../components/timestamp.ts"
import { excerpt, isActive, priorityLabel } from "./board-model.ts"

const activeStatusItems = [
  { value: "todo", label: "Backlog" },
  { value: "in_progress", label: "In progress" },
  { value: "waiting", label: "Waiting" },
]

export const TaskCard = <M>(
  h: Html.H<M>,
  options: {
    readonly task: Todo
    readonly selected: boolean
    readonly expanded: boolean
    readonly disabled: boolean
    readonly activeProject: string
    readonly activePriority: string
    readonly onSelection: (id: string) => M
    readonly onToggleExpand: (id: string) => M
    readonly onEdit: (id: string) => M
    readonly onComplete: (id: string) => M
    readonly onCancel: (id: string) => M
    readonly onStatus: (
      id: string,
      status: "todo" | "in_progress" | "waiting",
    ) => M
    readonly onProjectClick: (project: string) => M
    readonly onPriorityClick: (priority: "3" | "2" | "1" | "0") => M
  },
) => {
  const { task, disabled, expanded } = options
  const active = isActive(task)
  const summary = excerpt(task.description)
  const cardClass = [
    "task-card",
    `status-${task.status}`,
    `priority-level-${task.priority}`,
    options.selected ? "is-selected" : "",
    expanded ? "is-expanded" : "",
  ]
    .filter(Boolean)
    .join(" ")
  return h.article
    .key(task.id)
    .class(cardClass)
    .children(
      h.div.class("task-row").children(
        active
          ? h.button
              .attr("type", "button")
              .class(`task-check p${task.priority}`)
              .attr("aria-label", `Complete ${task.title}`)
              .attr("title", `Complete ${task.title}`)
              .disabled(disabled)
              .on("click", options.onComplete(task.id))
              .children(
                h.span.class("task-check-ring").attr("aria-hidden", "true"),
              )
          : h.span
              .class(`task-check is-static is-${task.status}`)
              .attr("aria-hidden", "true")
              .children(h.span.class("task-check-ring")),
        h.div.class("task-content").children(
          h.h3
            .class("task-title")
            .children(
              h.button
                .attr("type", "button")
                .class("task-title-toggle")
                .attr("aria-expanded", String(expanded))
                .on("click", options.onToggleExpand(task.id))
                .children(
                  h.span.class("task-title-text").children(task.title),
                  h.span.class("task-chevron").attr("aria-hidden", "true"),
                ),
            ),
          summary !== "" && h.p.class("task-excerpt").children(summary),
          h.div.class("task-meta").children(
            task.project !== null &&
              h.button
                .attr("type", "button")
                .class(
                  options.activeProject === task.project
                    ? "project is-clickable is-active"
                    : "project is-clickable",
                )
                .attr(
                  "aria-pressed",
                  String(options.activeProject === task.project),
                )
                .attr(
                  "title",
                  options.activeProject === task.project
                    ? `Clear project filter (${task.project})`
                    : `Filter by project ${task.project}`,
                )
                .on("click", options.onProjectClick(task.project))
                .children(task.project),
            task.priority > 0 &&
              h.button
                .attr("type", "button")
                .class(
                  options.activePriority === String(task.priority)
                    ? `priority p${task.priority} is-clickable is-active`
                    : `priority p${task.priority} is-clickable`,
                )
                .attr(
                  "aria-pressed",
                  String(options.activePriority === String(task.priority)),
                )
                .attr(
                  "title",
                  options.activePriority === String(task.priority)
                    ? `Clear priority filter (P${task.priority})`
                    : `Filter by P${task.priority} · ${priorityLabel[task.priority]}`,
                )
                .on(
                  "click",
                  options.onPriorityClick(
                    String(task.priority) as "3" | "2" | "1" | "0",
                  ),
                )
                .children(
                  `P${task.priority}`,
                  h.span
                    .class("priority-word")
                    .children(` · ${priorityLabel[task.priority]}`),
                ),
            task.due !== null &&
              h.span
                .class("task-due")
                .children(
                  "Due ",
                  DueDate(h, task.due),
                  task.repeat !== null && ` · ${task.repeat}`,
                ),
            task.due === null &&
              task.repeat !== null &&
              h.span.class("task-due").children(`Repeats ${task.repeat}`),
            task.sources.length > 0 &&
              h.span
                .class("task-sources-pill")
                .children(
                  `${task.sources.length} ${task.sources.length === 1 ? "source" : "sources"}`,
                ),
            h.span
              .class("task-updated")
              .children(CompactDate(h, task.updatedAt)),
          ),
        ),
        active &&
          h.div.class("task-select-wrap").children(
            AppCheckbox(h, {
              key: `select-${task.id}`,
              checked: options.selected,
              disabled,
              ariaLabel: `Select ${task.title}`,
              onToggle: () => options.onSelection(task.id),
            }),
          ),
      ),
      h.div.class("task-drawer").children(
        h.div.class("task-drawer-body").children(
          task.description.trim() !== "" &&
            h.p.class("task-description").children(task.description),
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
                    .children(
                      `Attachments: ${source.attachmentIds.join(", ")}`,
                    ),
              ),
          ),
          h.div
            .class("task-technical")
            .children(
              h.code.class("serial").attr("title", task.id).children(task.id),
              h.span
                .class("revision")
                .attr("title", `Revision ${task.revision}`)
                .children(`r${task.revision}`),
              h.span
                .class("task-full-time")
                .children(Timestamp(h, task.updatedAt)),
            ),
        ),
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
              .class("cancel")
              .attr("aria-label", `Cancel ${task.title}`)
              .disabled(disabled)
              .on("click", options.onCancel(task.id))
              .children("Cancel"),
            AppSelect(h, {
              key: `status-${task.id}`,
              props: {
                value: task.status,
                items: activeStatusItems,
                ariaLabel: `Status for ${task.title}`,
                disabled,
                compact: true,
              },
              onEmit: {
                Picked: ({ value }) => {
                  if (value === "in_progress" || value === "waiting") {
                    return options.onStatus(task.id, value)
                  }
                  return options.onStatus(task.id, "todo")
                },
              },
            }),
          ),
      ),
    )
}
