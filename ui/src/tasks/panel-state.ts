import { FailureReason, Operation, TodoPage } from "#domain/todo"
import { ListTodos } from "#queries/list-todos"
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { RefreshProps } from "../lifecycle/refresh.ts"
import { Draft } from "./draft.ts"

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
  ClickedLayout: { layout: Schema.Literals(["board", "list"]) },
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

export const TasksPanelModel = Schema.Struct({
  retained: AsyncResult.Schema({ success: TodoPage, error: FailureReason }),
  after: Schema.NullOr(Schema.String),
  history: Schema.Array(Schema.NullOr(Schema.String)),
  search: Schema.String,
  layout: Schema.Literals(["board", "list"]),
  selected: Schema.Array(Schema.String),
  draft: Schema.NullOr(Draft),
  pending: Schema.NullOr(Operation),
  saving: Schema.Boolean,
  blocked: Schema.Boolean,
  reconciling: Schema.Boolean,
  notice: Schema.String,
  error: Schema.NullOr(FailureReason),
})

export const TasksPanelDef = Html.component({
  name: "TasksPanel",
  props: RefreshProps,
  model: TasksPanelModel,
  message: TasksPanelMessage,
  queries: {
    todos: {
      query: ListTodos,
      args: ({ model, props }) =>
        props.active !== false &&
        !model.saving &&
        (!model.blocked || model.reconciling)
          ? { after: model.after }
          : undefined,
      onChange: () => TasksPanelMessage.ChangedTodos(),
    },
  },
})
