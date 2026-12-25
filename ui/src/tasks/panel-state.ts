import {
  FailureReason,
  Operation,
  TaskLayout,
  TaskListState,
  Todo,
  TodoPage,
} from "#domain/todo"
import { ListTodos } from "#queries/list-todos"
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { RefreshProps } from "../lifecycle/refresh.ts"
import { TaskPriorityFilter, TaskSort, TasksRoute } from "../routes.ts"
import { Draft, isValidIdentifier } from "./draft.ts"

export const BatchAction = Schema.Literals([
  "Complete",
  "Cancel",
  "todo",
  "in_progress",
  "waiting",
])
export type BatchAction = typeof BatchAction.Type

export const TasksPanelMessage = UiSchema.TaggedEnum({
  UpdatedSearch: { search: Schema.String },
  UpdatedProject: { project: Schema.String },
  PickedProject: { project: Schema.String },
  PickedPriority: { priority: TaskPriorityFilter },
  PickedSort: { sort: TaskSort },
  ClickedProjectPill: { project: Schema.String },
  ClickedPriorityPill: { priority: TaskPriorityFilter },
  AppliedFilters: { seq: Schema.Natural },
  SubmittedFilters: {},
  ClickedState: { state: TaskListState },
  ClickedLayout: { layout: TaskLayout },
  OpenedFilters: {},
  ClosedFilters: {},
  OpenedDisplay: {},
  ClosedDisplay: {},
  ToggledColumn: { status: Todo.fields.status },
  ResetColumns: {},
  ClickedClearFilters: {},
  ClickedClearSelection: {},
  ClickedCapture: {},
  UpdatedDraft: { draft: Draft },
  ClosedEditor: {},
  SubmittedDraft: {},
  ToggledTaskSelection: { id: Schema.String },
  RequestedTaskEdit: { id: Schema.String },
  RequestedTaskComplete: { id: Schema.String },
  RequestedTaskCancel: { id: Schema.String },
  RequestedTaskStatus: {
    id: Schema.String,
    status: Schema.Literals(["todo", "in_progress", "waiting"]),
  },
  ClickedBatch: { action: BatchAction },
  ConfirmedChange: {},
  DismissedChange: {},
  ClickedNext: {},
  ClickedPrevious: {},
  ClickedRefresh: {},
  ChangedTodos: {},
  SucceededMutateTodos: { count: Schema.Natural },
  FailedMutateTodos: { reason: FailureReason },
})

export const TasksPanelProps = Schema.Struct({
  ...RefreshProps.fields,
  route: Schema.optionalKey(TasksRoute),
})
export type TasksPanelProps = typeof TasksPanelProps.Type

export const TasksPanelModel = Schema.Struct({
  retained: AsyncResult.Schema({ success: TodoPage, error: FailureReason }),
  after: Schema.NullOr(Schema.String),
  history: Schema.Array(Schema.NullOr(Schema.String)),
  search: Schema.String,
  project: Schema.String,
  appliedSearch: Schema.String,
  appliedProject: Schema.String,
  filterSeq: Schema.Natural,
  pendingFilter: Schema.Boolean,
  state: TaskListState,
  priority: TaskPriorityFilter,
  sort: TaskSort,
  layout: TaskLayout,
  filtersOpen: Schema.Boolean,
  displayOpen: Schema.Boolean,
  hiddenColumns: Schema.Array(Todo.fields.status),
  knownProjects: Schema.Array(Schema.String),
  selected: Schema.Array(Schema.String),
  draft: Schema.NullOr(Draft),
  pending: Schema.NullOr(Operation),
  saving: Schema.Boolean,
  blocked: Schema.Boolean,
  reconciling: Schema.Boolean,
  notice: Schema.String,
  error: Schema.NullOr(FailureReason),
})

export const taskAppliedFilters = (
  props: TasksPanelProps,
  model: typeof TasksPanelModel.Type,
) =>
  props.route !== undefined
    ? {
        search: props.route.search.q,
        project: props.route.search.project,
        state: props.route.search.state,
        priority: props.route.search.priority,
        sort: props.route.search.sort,
        layout: props.route.search.layout,
      }
    : {
        search: model.appliedSearch,
        project: model.appliedProject,
        state: model.state,
        priority: model.priority,
        sort: model.sort,
        layout: model.layout,
      }

export const taskInputState = (
  props: TasksPanelProps,
  model: typeof TasksPanelModel.Type,
) => {
  const applied = taskAppliedFilters(props, model)
  return {
    ...applied,
    search: model.pendingFilter ? model.search : applied.search,
    project: model.pendingFilter ? model.project : applied.project,
  }
}

export const projectFilterValid = (value: string) =>
  value.trim() === "" || isValidIdentifier(value)

export const TasksPanelDef = Html.component({
  name: "TasksPanel",
  props: TasksPanelProps,
  model: TasksPanelModel,
  message: TasksPanelMessage,
  queries: {
    todos: {
      query: ListTodos,
      args: ({ model, props }) => {
        const applied = taskAppliedFilters(props, model)
        return props.active !== false &&
          !model.saving &&
          (!model.blocked || model.reconciling) &&
          projectFilterValid(applied.project)
          ? {
              query: applied.search.trim(),
              project: applied.project.trim(),
              state: applied.state,
              after: model.after,
            }
          : undefined
      },
      onChange: () => TasksPanelMessage.ChangedTodos(),
    },
  },
})
