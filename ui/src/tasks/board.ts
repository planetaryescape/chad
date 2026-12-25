import { TaskLayout, TaskListState, Todo } from "#domain/todo"
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { TaskPriorityFilter, TaskSort } from "../routes.ts"
import { columns, sortColumnTasks } from "./board-model.ts"
import { TaskCard } from "./card.ts"

const eventFields = {
  ToggledSelection: { id: Schema.String },
  RequestedEdit: { id: Schema.String },
  RequestedComplete: { id: Schema.String },
  RequestedCancel: { id: Schema.String },
  RequestedStatus: {
    id: Schema.String,
    status: Schema.Literals(["todo", "in_progress", "waiting"]),
  },
  ClickedProject: { project: Schema.String },
  ClickedPriority: { priority: TaskPriorityFilter },
}

export const TaskBoardEvents = UiSchema.TaggedEnum(eventFields)

const TaskBoardMessage = UiSchema.TaggedEnum({
  ...eventFields,
  ToggledColumn: { status: Todo.fields.status },
  ResetColumns: {},
})

const scopeColumns = (state: TaskListState) => {
  if (state === "open") {
    return columns.filter(
      (column) => column.status !== "done" && column.status !== "cancelled",
    )
  }
  if (state === "closed") {
    return columns.filter(
      (column) => column.status === "done" || column.status === "cancelled",
    )
  }
  return columns
}

export const TaskBoard = Html.component({
  name: "TaskBoard",
  props: Schema.Struct({
    tasks: Schema.Array(Todo),
    selected: Schema.Array(Schema.String),
    disabled: Schema.Boolean,
    hasFilters: Schema.Boolean,
    state: TaskListState,
    layout: TaskLayout,
    sort: TaskSort,
    activeProject: Schema.String,
    activePriority: TaskPriorityFilter,
    summaryText: Schema.String,
  }),
  model: Schema.Struct({ hidden: Schema.Array(Todo.fields.status) }),
  message: TaskBoardMessage,
  events: TaskBoardEvents,
}).make({
  init: () => ({ hidden: ["cancelled"] }),
  update: ($, message) => {
    if (message._tag === "ToggledColumn") {
      return $.evolve({
        hidden: $.model.hidden.includes(message.status)
          ? $.model.hidden.filter((status) => status !== message.status)
          : [...$.model.hidden, message.status],
      })
    }
    if (message._tag === "ResetColumns") {
      return $.evolve({ hidden: [] })
    }
    return $.props.disabled ? $.model : $.emit(message)
  },
  view: (h, model) => {
    const tasks = h.props.tasks
    const available = scopeColumns(h.props.state)
    const visible = available.filter(
      (column) =>
        h.props.state === "closed" || !model.hidden.includes(column.status),
    )
    return h.div.class("task-board-frame").children(
      h.div.class("board-subbar").children(
        h.div
          .class("column-toggles")
          .attr("role", "group")
          .attr("aria-label", "Visible columns")
          .children(
            available.map((column) => {
              const shown =
                h.props.state === "closed" ||
                !model.hidden.includes(column.status)
              const count = tasks.filter(
                (task) => task.status === column.status,
              ).length
              return h.button
                .key(column.status)
                .attr("type", "button")
                .class(`column-toggle ${column.status}`)
                .attr("aria-pressed", String(shown))
                .attr(
                  "aria-label",
                  `${shown ? "Hide" : "Show"} ${column.label} column`,
                )
                .disabled(h.props.state === "closed")
                .on(
                  "click",
                  TaskBoardMessage.ToggledColumn({ status: column.status }),
                )
                .children(
                  column.label,
                  h.span.class("toggle-count").children(String(count)),
                )
            }),
          ),
        h.p
          .class("board-summary muted")
          .attr("role", "status")
          .children(h.props.summaryText),
      ),
      visible.length === 0
        ? h.div
            .class("empty-columns")
            .children(
              h.p.class("empty").children("All columns are hidden."),
              h.button
                .attr("type", "button")
                .on("click", TaskBoardMessage.ResetColumns())
                .children("Show all columns"),
            )
        : h.div
            .class(`task-board ${h.props.layout}`)
            .attr("role", "region")
            .attr("aria-label", "Saved tasks list")
            .attr("tabindex", "0")
            .children(
              visible.map((column) => {
                const cards = sortColumnTasks(
                  tasks.filter((task) => task.status === column.status),
                  column.status,
                  h.props.sort,
                )
                return h.section
                  .key(column.status)
                  .class(`task-column ${column.status}`)
                  .attr("aria-label", `${column.label} tasks`)
                  .children(
                    h.header
                      .class("column-heading")
                      .children(
                        h.h2.children(column.label),
                        h.span.class("count").children(String(cards.length)),
                      ),
                    cards.map((task) =>
                      TaskCard(h, {
                        task,
                        selected: h.props.selected.includes(task.id),
                        disabled: h.props.disabled,
                        activeProject: h.props.activeProject,
                        activePriority: h.props.activePriority,
                        onSelection: (id) =>
                          TaskBoardEvents.ToggledSelection({ id }),
                        onEdit: (id) => TaskBoardEvents.RequestedEdit({ id }),
                        onComplete: (id) =>
                          TaskBoardEvents.RequestedComplete({ id }),
                        onCancel: (id) =>
                          TaskBoardEvents.RequestedCancel({ id }),
                        onStatus: (id, status) =>
                          TaskBoardEvents.RequestedStatus({ id, status }),
                        onProjectClick: (project) =>
                          TaskBoardEvents.ClickedProject({ project }),
                        onPriorityClick: (priority) =>
                          TaskBoardEvents.ClickedPriority({ priority }),
                      }),
                    ),
                    cards.length === 0 &&
                      h.p
                        .class("empty")
                        .children(
                          h.props.hasFilters
                            ? "No matching tasks."
                            : "No tasks here.",
                        ),
                  )
              }),
            ),
    )
  },
})
