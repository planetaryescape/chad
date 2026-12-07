import { Todo } from "#domain/todo"
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { columns, visibleTasks } from "./board-model.ts"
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
}

export const TaskBoardEvents = UiSchema.TaggedEnum(eventFields)

const TaskBoardMessage = UiSchema.TaggedEnum({
  ...eventFields,
  ToggledColumn: { status: Todo.fields.status },
})

export const TaskBoard = Html.component({
  name: "TaskBoard",
  props: Schema.Struct({
    tasks: Schema.Array(Todo),
    selected: Schema.Array(Schema.String),
    disabled: Schema.Boolean,
    search: Schema.String,
    layout: Schema.Literals(["board", "list"]),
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
    return $.props.disabled ? $.model : $.emit(message)
  },
  view: (h, model) => {
    const tasks = visibleTasks(h.props.tasks, h.props.search)
    return h.div.class("task-board-frame").children(
      h.div
        .class("column-toggles")
        .attr("role", "group")
        .attr("aria-label", "Visible columns")
        .children(
          columns.map((column) => {
            const shown = !model.hidden.includes(column.status)
            return h.button
              .key(column.status)
              .attr("type", "button")
              .class(`column-toggle ${column.status}`)
              .attr("aria-pressed", String(shown))
              .attr(
                "aria-label",
                `${shown ? "Hide" : "Show"} ${column.label} column`,
              )
              .on(
                "click",
                TaskBoardMessage.ToggledColumn({ status: column.status }),
              )
              .children(
                column.label,
                h.span
                  .class("toggle-count")
                  .children(
                    String(
                      tasks.filter((task) => task.status === column.status)
                        .length,
                    ),
                  ),
              )
          }),
        ),
      h.div
        .class(`task-board ${h.props.layout}`)
        .attr("role", "region")
        .attr("aria-label", "Tasks on this page")
        .attr("tabindex", "0")
        .children(
          columns
            .filter((column) => !model.hidden.includes(column.status))
            .map((column) => {
              const cards = tasks.filter(
                (task) => task.status === column.status,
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
                      onSelection: (id) =>
                        TaskBoardEvents.ToggledSelection({ id }),
                      onEdit: (id) => TaskBoardEvents.RequestedEdit({ id }),
                      onComplete: (id) =>
                        TaskBoardEvents.RequestedComplete({ id }),
                      onCancel: (id) => TaskBoardEvents.RequestedCancel({ id }),
                      onStatus: (id, status) =>
                        TaskBoardEvents.RequestedStatus({ id, status }),
                    }),
                  ),
                  cards.length === 0 &&
                    h.p
                      .class("empty")
                      .children(
                        h.props.search.trim() === ""
                          ? "No tasks on this page."
                          : "No matching tasks on this page.",
                      ),
                )
            }),
        ),
    )
  },
})
