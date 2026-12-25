import {
  failureText,
  type Operation,
  type TaskListState,
  type Todo,
  type TodoPage,
  type TriageChange,
} from "#domain/todo"
import { Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AppSelect, AppToggleGroup } from "../components/kit.ts"
import { retainedResult } from "../lifecycle/refresh.ts"
import { TaskPriorityFilter, TaskSort } from "../routes.ts"
import { priorityLabel, statusLabel } from "./board-model.ts"
import { TaskBoard } from "./board.ts"
import { TaskEditor } from "./editor.ts"
import {
  projectFilterValid,
  taskAppliedFilters,
  taskInputState,
  TasksPanelDef,
  TasksPanelMessage as Message,
  TasksPanelModel,
} from "./panel-state.ts"

const stateOptions: ReadonlyArray<{
  readonly value: TaskListState
  readonly label: string
}> = [
  { value: "all", label: "All" },
  { value: "open", label: "Open" },
  { value: "closed", label: "Closed" },
]

const priorityFilterItems: ReadonlyArray<{
  readonly value: TaskPriorityFilter
  readonly label: string
}> = [
  { value: "all", label: "All priorities" },
  { value: "3", label: "P3 · High" },
  { value: "2", label: "P2 · Medium" },
  { value: "1", label: "P1 · Low" },
  { value: "0", label: "No priority" },
]

const sortItems: ReadonlyArray<{
  readonly value: TaskSort
  readonly label: string
}> = [
  { value: "priority", label: "Sort: Priority" },
  { value: "updated", label: "Sort: Recently updated" },
  { value: "oldest", label: "Sort: Oldest updated" },
]

const taskLabel = (tasks: ReadonlyArray<Todo>, id: string) => {
  const task = tasks.find((entry) => entry.id === id)
  return task === undefined ? id : `“${task.title}” (${id})`
}

const describePending = (pending: Operation, tasks: ReadonlyArray<Todo>) => {
  switch (pending._tag) {
    case "Complete":
      return `Mark ${taskLabel(tasks, pending.id)} as done?`
    case "Cancel":
      return `Cancel ${taskLabel(tasks, pending.id)}?`
    case "SetStatus":
      return `Move ${taskLabel(tasks, pending.id)} to ${statusLabel[pending.status]}?`
    case "Triage":
      return `Apply changes to ${pending.changes.length} selected task${pending.changes.length === 1 ? "" : "s"}?`
    default:
      return `Apply change to ${taskLabel(tasks, pending.id)}?`
  }
}

const describeChange = (change: TriageChange, tasks: ReadonlyArray<Todo>) => {
  const label = taskLabel(tasks, change.id)
  switch (change._tag) {
    case "Complete":
      return `${label} → Done`
    case "Cancel":
      return `${label} → Cancelled`
    case "SetStatus":
      return `${label} → ${statusLabel[change.status]}`
    case "Edit":
      return `${label} → Edit`
  }
}

const summaryText = (
  count: number,
  page: TodoPage,
  pageNumber: number,
  hasFilters: boolean,
) => {
  const label = `${count} ${count === 1 ? "task" : "tasks"}`
  const parts = [hasFilters ? `${label} matched` : label]
  if (pageNumber > 1) parts.push(`page ${pageNumber}`)
  if (page.next !== null) parts.push("more available")
  return parts.join(" · ")
}

const PageBody = TasksPanelDef.fragment(
  (h, page: TodoPage, stale: boolean, model: typeof TasksPanelModel.Type) => {
    const view = taskAppliedFilters(h.props, model)
    const filteredTasks =
      view.priority === "all"
        ? page.tasks
        : page.tasks.filter((task) => String(task.priority) === view.priority)
    const hasFilters =
      view.search.trim() !== "" ||
      view.project.trim() !== "" ||
      view.state !== "all" ||
      view.priority !== "all"
    const disabled =
      stale || h.queries.todos.waiting || model.saving || model.blocked
    const showPagination = model.history.length > 0 || page.next !== null
    return h.div.class("tasks-body").children(
      model.selected.length > 0 &&
        h.div
          .class("batch-bar")
          .attr("aria-label", "Selected task actions")
          .children(
            h.p.children(`${model.selected.length} selected`),
            h.div.class("actions").children(
              h.button
                .attr("type", "button")
                .disabled(disabled)
                .on("click", Message.ClickedBatch({ action: "Complete" }))
                .children("Complete selected"),
              h.button
                .attr("type", "button")
                .disabled(disabled)
                .on("click", Message.ClickedBatch({ action: "Cancel" }))
                .children("Cancel selected"),
              h.button
                .attr("type", "button")
                .disabled(disabled)
                .on("click", Message.ClickedBatch({ action: "todo" }))
                .children("Backlog selected"),
              h.button
                .attr("type", "button")
                .disabled(disabled)
                .on("click", Message.ClickedBatch({ action: "in_progress" }))
                .children("In progress selected"),
              h.button
                .attr("type", "button")
                .disabled(disabled)
                .on("click", Message.ClickedBatch({ action: "waiting" }))
                .children("Waiting selected"),
              h.button
                .attr("type", "button")
                .disabled(model.saving)
                .on("click", Message.ClickedClearSelection())
                .children("Clear selection"),
            ),
          ),
      TaskBoard(h, {
        props: {
          tasks: filteredTasks,
          hasFilters,
          state: view.state,
          layout: view.layout,
          sort: view.sort,
          activeProject: view.project.trim(),
          activePriority: view.priority,
          selected: model.selected,
          disabled,
          summaryText: summaryText(
            filteredTasks.length,
            page,
            model.history.length + 1,
            hasFilters,
          ),
        },
        onEmit: {
          ToggledSelection: ({ id }) => Message.ToggledTaskSelection({ id }),
          RequestedEdit: ({ id }) => Message.RequestedTaskEdit({ id }),
          RequestedComplete: ({ id }) => Message.RequestedTaskComplete({ id }),
          RequestedCancel: ({ id }) => Message.RequestedTaskCancel({ id }),
          RequestedStatus: ({ id, status }) =>
            Message.RequestedTaskStatus({ id, status }),
          ClickedProject: ({ project }) =>
            Message.ClickedProjectPill({ project }),
          ClickedPriority: ({ priority }) =>
            Message.ClickedPriorityPill({ priority }),
        },
      }),
      showPagination &&
        h.div.class("pagination").children(
          h.button
            .attr("type", "button")
            .disabled(disabled || model.history.length === 0)
            .on("click", Message.ClickedPrevious())
            .children("Previous page"),
          h.button
            .attr("type", "button")
            .disabled(disabled || page.next === null)
            .on("click", Message.ClickedNext())
            .children("Next page"),
        ),
    )
  },
)

export const TasksPanelView = TasksPanelDef.view((h, model) => {
  const view = taskInputState(h.props, model)
  const validProject = projectFilterValid(view.project)
  const trimmedProject = view.project.trim()
  const hasFilters =
    view.search.trim() !== "" ||
    trimmedProject !== "" ||
    view.state !== "all" ||
    view.priority !== "all"
  const ready =
    AsyncResult.isSuccess(h.queries.todos) && !h.queries.todos.waiting
  const disabled = model.saving || model.blocked || !ready
  const pending = model.pending
  const currentResult = retainedResult(h.queries.todos, model.retained)
  const loadedTasks = AsyncResult.isSuccess(currentResult)
    ? currentResult.value.tasks
    : []
  const projectSet = new Set(model.knownProjects)
  for (const task of loadedTasks) {
    if (task.project !== null && task.project !== "") {
      projectSet.add(task.project)
    }
  }
  if (trimmedProject !== "") projectSet.add(trimmedProject)
  const projectItems = [
    { value: "", label: "All projects" },
    ...[...projectSet]
      .sort((a, b) => a.localeCompare(b))
      .map((project) => ({ value: project, label: project })),
  ]
  const activeFilterCount =
    (trimmedProject !== "" ? 1 : 0) +
    (view.priority !== "all" ? 1 : 0) +
    (view.state !== "all" ? 1 : 0) +
    (view.sort !== "priority" ? 1 : 0)
  return h.section
    .class("tasks-panel")
    .attr("aria-label", "Saved tasks")
    .children(
      h.div
        .class(model.filtersOpen ? "toolbar is-filters-open" : "toolbar")
        .children(
          h.form
            .class("toolbar-filters")
            .attr("aria-label", "Task filters")
            .on("submit", Message.SubmittedFilters())
            .children(
              h.label.class("search").children(
                h.span.class("search-icon").attr("aria-hidden", "true"),
                h.input
                  .attr("type", "search")
                  .attr("aria-label", "Search tasks")
                  .attr("placeholder", "Search tasks…")
                  .attr("maxlength", "200")
                  .value(view.search)
                  .on("input", ({ value }) =>
                    Message.UpdatedSearch({ search: value }),
                  ),
              ),
              h.div.class("filter-controls").children(
                AppSelect(h, {
                  key: "task-project-filter",
                  props: {
                    value: trimmedProject,
                    items: projectItems,
                    ariaLabel: "Filter tasks by project",
                  },
                  onEmit: {
                    Picked: ({ value }) =>
                      Message.PickedProject({ project: value }),
                  },
                }),
                AppSelect(h, {
                  key: "task-priority-filter",
                  props: {
                    value: view.priority,
                    items: priorityFilterItems,
                    ariaLabel: "Filter tasks by priority",
                  },
                  onEmit: {
                    Picked: ({ value }) =>
                      Message.PickedPriority({
                        priority: Option.getOrElse(
                          Schema.decodeUnknownOption(TaskPriorityFilter)(value),
                          () => "all",
                        ),
                      }),
                  },
                }),
                AppSelect(h, {
                  key: "task-sort",
                  props: {
                    value: view.sort,
                    items: sortItems,
                    ariaLabel: "Sort tasks",
                  },
                  onEmit: {
                    Picked: ({ value }) =>
                      Message.PickedSort({
                        sort: Option.getOrElse(
                          Schema.decodeUnknownOption(TaskSort)(value),
                          () => "priority",
                        ),
                      }),
                  },
                }),
                AppToggleGroup(h, {
                  key: "task-scope",
                  value: view.state,
                  ariaLabel: "Task scope",
                  items: stateOptions,
                  onChange: (state) => Message.ClickedState({ state }),
                }),
              ),
            ),
          h.div.class("actions").children(
            h.button
              .attr("type", "button")
              .class(
                activeFilterCount > 0
                  ? "mobile-filter-toggle has-active"
                  : "mobile-filter-toggle",
              )
              .attr("aria-expanded", String(model.filtersOpen))
              .attr(
                "aria-label",
                activeFilterCount > 0
                  ? `Filters (${activeFilterCount} active)`
                  : "Filters",
              )
              .on("click", Message.ToggledFilters())
              .children(
                h.span.class("filter-icon").attr("aria-hidden", "true"),
                activeFilterCount > 0 &&
                  h.span
                    .class("filter-count-badge")
                    .children(String(activeFilterCount)),
              ),
            AppToggleGroup(h, {
              key: "task-layout",
              className: "layout-toggle",
              value: view.layout,
              ariaLabel: "Layout",
              items: [
                { value: "board", label: "Board" },
                { value: "list", label: "List" },
              ],
              onChange: (layout) => Message.ClickedLayout({ layout }),
            }),
            h.button
              .attr("type", "button")
              .class("primary new-task-btn")
              .disabled(disabled)
              .on("click", Message.ClickedCapture())
              .children("New task"),
            h.button
              .attr("type", "button")
              .class(model.blocked ? "refresh-btn is-blocked" : "refresh-btn")
              .disabled(model.saving || h.queries.todos.waiting)
              .on("click", Message.ClickedRefresh())
              .children(
                h.span.class("refresh-icon").attr("aria-hidden", "true"),
                h.span
                  .class("refresh-label")
                  .children(
                    model.blocked ? "Refresh & discard draft" : "Refresh tasks",
                  ),
              ),
          ),
        ),
      hasFilters &&
        h.div
          .class("active-filters")
          .attr("aria-label", "Active task filters")
          .children(
            trimmedProject !== "" &&
              h.button
                .attr("type", "button")
                .class("filter-chip")
                .on("click", Message.PickedProject({ project: "" }))
                .children(`Project: ${trimmedProject}`, h.span.children("×")),
            view.priority !== "all" &&
              h.button
                .attr("type", "button")
                .class("filter-chip")
                .on("click", Message.PickedPriority({ priority: "all" }))
                .children(
                  view.priority === "0"
                    ? "Priority: None"
                    : `Priority: P${view.priority} · ${priorityLabel[Number(view.priority) as 1 | 2 | 3]}`,
                  h.span.children("×"),
                ),
            view.state !== "all" &&
              h.button
                .attr("type", "button")
                .class("filter-chip")
                .on("click", Message.ClickedState({ state: "all" }))
                .children(`Scope: ${view.state}`, h.span.children("×")),
            view.search.trim() !== "" &&
              h.button
                .attr("type", "button")
                .class("filter-chip")
                .on("click", Message.UpdatedSearch({ search: "" }))
                .children(
                  `Search: ${view.search.trim()}`,
                  h.span.children("×"),
                ),
            h.button
              .attr("type", "button")
              .class("clear-filters")
              .on("click", Message.ClickedClearFilters())
              .children("Clear"),
          ),
      !validProject &&
        h.p
          .class("field-hint is-error")
          .attr("role", "status")
          .children(
            "Project filter must start with a letter or digit and use only letters, digits, ., _, : or -.",
          ),
      model.notice !== "" &&
        h.p.class("notice").attr("role", "status").children(model.notice),
      model.error !== null &&
        h.p
          .class("warning")
          .attr("role", "alert")
          .children(failureText[model.error]),
      model.saving &&
        h.p.attr("role", "status").children("Saving to the native task store…"),
      model.draft !== null &&
        TaskEditor(h, {
          draft: model.draft,
          disabled,
          onDraft: (draft) => Message.UpdatedDraft({ draft }),
          onSubmit: Message.SubmittedDraft(),
          onClose: Message.ClosedEditor(),
        }),
      pending !== null &&
        h.section
          .class("confirmation")
          .attr("aria-label", "Confirm task change")
          .children(
            h.h2.children("Confirm task change"),
            h.p.children(describePending(pending, loadedTasks)),
            pending._tag === "Triage" &&
              h.ul.children(
                pending.changes.map((change) =>
                  h.li
                    .key(change.id)
                    .children(describeChange(change, loadedTasks)),
                ),
              ),
            h.div
              .class("actions")
              .children(
                h.button
                  .attr("type", "button")
                  .class("primary")
                  .disabled(disabled)
                  .on("click", Message.ConfirmedChange())
                  .children("Confirm change"),
                h.button
                  .attr("type", "button")
                  .disabled(model.saving)
                  .on("click", Message.DismissedChange())
                  .children("Keep unchanged"),
              ),
          ),
      validProject &&
        AsyncResult.match(currentResult, {
          onInitial: () =>
            h.p.attr("role", "status").children("Loading saved tasks…"),
          onFailure: ({ previousSuccess }) =>
            h.div.class("tasks-body").children(
              h.p
                .class("warning")
                .attr("role", "alert")
                .children(
                  "Could not refresh saved tasks. Any tasks below are from the last successful read; changes are disabled.",
                ),
              Option.match(previousSuccess, {
                onNone: () => null,
                onSome: ({ value }) => PageBody(h, value, true, model),
              }),
            ),
          onSuccess: ({ value }) => PageBody(h, value, false, model),
        }),
    )
})
