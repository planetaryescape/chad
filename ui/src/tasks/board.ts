import { TaskLayout, TaskListState, Todo } from "#domain/todo"
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Popover, ToggleGroup } from "@effect/ui-kit"
import { Schema } from "effect"
import { AppCheckbox } from "../components/kit.ts"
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
  FocusedColumn: { status: Schema.NullOr(Todo.fields.status) },
  OpenedColumns: {},
  ClosedColumns: {},
  ToggledExpand: { id: Schema.String },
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
  model: Schema.Struct({
    hidden: Schema.Array(Todo.fields.status),
    focused: Schema.NullOr(Todo.fields.status),
    columnsOpen: Schema.Boolean,
    expanded: Schema.Array(Schema.String),
  }),
  message: TaskBoardMessage,
  events: TaskBoardEvents,
}).make({
  init: () => ({
    hidden: ["cancelled"],
    focused: null,
    columnsOpen: false,
    expanded: [],
  }),
  update: ($, message) => {
    if (message._tag === "ToggledColumn") {
      return $.evolve({
        focused: null,
        hidden: $.model.hidden.includes(message.status)
          ? $.model.hidden.filter((status) => status !== message.status)
          : [...$.model.hidden, message.status],
      })
    }
    if (message._tag === "FocusedColumn") {
      const next =
        message.status === null || $.model.focused === message.status
          ? null
          : message.status
      return $.evolve({ focused: next, columnsOpen: false })
    }
    if (message._tag === "OpenedColumns") {
      return $.evolve({ columnsOpen: true })
    }
    if (message._tag === "ClosedColumns") {
      return $.evolve({ columnsOpen: false })
    }
    if (message._tag === "ToggledExpand") {
      return $.evolve({
        expanded: $.model.expanded.includes(message.id)
          ? $.model.expanded.filter((id) => id !== message.id)
          : [...$.model.expanded, message.id],
      })
    }
    if (message._tag === "ResetColumns") {
      return $.evolve({ hidden: [], focused: null, columnsOpen: false })
    }
    return $.props.disabled ? $.model : $.emit(message)
  },
  view: (h, model) => {
    const tasks = h.props.tasks
    const available = scopeColumns(h.props.state)
    const activeFocused =
      model.focused !== null &&
      available.some((column) => column.status === model.focused)
        ? model.focused
        : null
    const visible =
      activeFocused !== null
        ? available.filter((column) => column.status === activeFocused)
        : available.filter(
            (column) =>
              h.props.state === "closed" ||
              !model.hidden.includes(column.status),
          )
    const totalCount = available.reduce(
      (total, column) =>
        total + tasks.filter((task) => task.status === column.status).length,
      0,
    )
    const shownColumnsCount = available.filter(
      (column) =>
        h.props.state === "closed" || !model.hidden.includes(column.status),
    ).length
    const hasHiddenColumns = shownColumnsCount < available.length
    const boardClasses = [
      "task-board",
      h.props.layout,
      h.props.selected.length > 0 ? "has-selection" : "",
      activeFocused !== null ? "is-focused" : "",
    ]
      .filter(Boolean)
      .join(" ")
    return h.div.class("task-board-frame").children(
      h.div.class("board-subbar").children(
        ToggleGroup(h, {
          key: "board-status-tabs",
          props: {
            value: [activeFocused ?? "all"],
            items: [
              { value: "all" },
              ...available.map((column) => ({ value: column.status })),
            ],
          },
          onEmit: {
            Toggled: ({ value }) => {
              const next = value[0]
              if (next === undefined || next === "all") {
                return TaskBoardMessage.FocusedColumn({ status: null })
              }
              const match = available.find((column) => column.status === next)
              return match === undefined
                ? TaskBoardMessage.FocusedColumn({ status: null })
                : TaskBoardMessage.FocusedColumn({ status: match.status })
            },
          },
          view: (group) =>
            group
              .root(h.div.class("status-tabs"))
              .attr("aria-label", "Filter by status")
              .children(
                group
                  .item({
                    element: h.button.class("status-tab all"),
                    value: "all",
                  })
                  .children(
                    "All",
                    h.span.class("toggle-count").children(String(totalCount)),
                  ),
                available.map((column) => {
                  const count = tasks.filter(
                    (task) => task.status === column.status,
                  ).length
                  return group
                    .item({
                      element: h.button.class(`status-tab ${column.status}`),
                      value: column.status,
                    })
                    .children(
                      h.span.class("status-dot").attr("aria-hidden", "true"),
                      column.label,
                      h.span.class("toggle-count").children(String(count)),
                    )
                }),
              ),
        }),
        h.div.class("board-subbar-right").children(
          h.props.state !== "closed" &&
            activeFocused === null &&
            Popover(h, {
              key: "board-columns-popover",
              props: {
                open: model.columnsOpen,
                side: "bottom",
                align: "end",
                sideOffset: 6,
              },
              onEmit: {
                RequestedOpen: () => TaskBoardMessage.OpenedColumns(),
                RequestedClose: () => TaskBoardMessage.ClosedColumns(),
                Settled: () => undefined,
              },
              view: (popover) =>
                h.div.class("columns-popover").children(
                  popover
                    .trigger({
                      element: h.button.class(
                        hasHiddenColumns
                          ? "columns-trigger is-customized"
                          : "columns-trigger",
                      ),
                    })
                    .children(
                      "Columns",
                      h.span
                        .class("columns-badge")
                        .children(`${shownColumnsCount}/${available.length}`),
                      h.span.class("kit-select-icon").children("▾"),
                    ),
                  popover
                    .portal(h.dialog.class("kit-popover-portal"))
                    ?.children(
                      popover
                        .positioner(h.div.class("kit-popover-positioner"))
                        .children(
                          popover
                            .popup(
                              h.div.class("kit-popover-popup columns-menu"),
                            )
                            .children(
                              h.div
                                .class("columns-menu-header")
                                .children(
                                  popover
                                    .title(h.h3.class("columns-menu-title"))
                                    .children("Visible columns"),
                                  hasHiddenColumns &&
                                    h.button
                                      .attr("type", "button")
                                      .class("columns-reset")
                                      .on(
                                        "click",
                                        TaskBoardMessage.ResetColumns(),
                                      )
                                      .children("Show all"),
                                ),
                              h.div.class("columns-menu-list").children(
                                available.map((column) => {
                                  const shown = !model.hidden.includes(
                                    column.status,
                                  )
                                  const count = tasks.filter(
                                    (task) => task.status === column.status,
                                  ).length
                                  return h.label
                                    .key(column.status)
                                    .class(`columns-menu-row ${column.status}`)
                                    .children(
                                      AppCheckbox(h, {
                                        key: `col-vis-${column.status}`,
                                        checked: shown,
                                        ariaLabel: `Show ${column.label} column`,
                                        onToggle: () =>
                                          TaskBoardMessage.ToggledColumn({
                                            status: column.status,
                                          }),
                                      }),
                                      h.span
                                        .class("status-dot")
                                        .attr("aria-hidden", "true"),
                                      h.span
                                        .class("columns-menu-label")
                                        .children(column.label),
                                      h.span
                                        .class("toggle-count")
                                        .children(String(count)),
                                    )
                                }),
                              ),
                            ),
                        ),
                    ),
                ),
            }),
          h.p
            .class(
              h.props.hasFilters
                ? "board-summary muted is-filtered"
                : "board-summary muted",
            )
            .attr("role", "status")
            .children(h.props.summaryText),
        ),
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
            .class(boardClasses)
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
                    h.header.class("column-heading").children(
                      h.button
                        .attr("type", "button")
                        .class("column-heading-button")
                        .attr(
                          "title",
                          activeFocused === column.status
                            ? "Show all columns"
                            : `Focus ${column.label}`,
                        )
                        .on(
                          "click",
                          TaskBoardMessage.FocusedColumn({
                            status:
                              activeFocused === column.status
                                ? null
                                : column.status,
                          }),
                        )
                        .children(
                          h.h2.children(column.label),
                          h.span.class("count").children(String(cards.length)),
                        ),
                      activeFocused === column.status &&
                        h.button
                          .attr("type", "button")
                          .class("column-unfocus")
                          .on(
                            "click",
                            TaskBoardMessage.FocusedColumn({ status: null }),
                          )
                          .children("← All columns"),
                    ),
                    h.div.class("column-list").children(
                      cards.map((task) =>
                        TaskCard(h, {
                          task,
                          selected: h.props.selected.includes(task.id),
                          expanded: model.expanded.includes(task.id),
                          disabled: h.props.disabled,
                          activeProject: h.props.activeProject,
                          activePriority: h.props.activePriority,
                          onSelection: (id) =>
                            TaskBoardEvents.ToggledSelection({ id }),
                          onToggleExpand: (id) =>
                            TaskBoardMessage.ToggledExpand({ id }),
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
                    ),
                  )
              }),
            ),
    )
  },
})
