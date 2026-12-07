import { Operation, TriageChange, type Todo } from "#domain/todo"
import { ListTodos } from "#queries/list-todos"
import { Command, Component } from "@effect/ui"
import { Effect, Layer } from "effect"
import { AsyncResult } from "effect/reactivity"
import { retainedResult } from "../lifecycle/refresh.ts"
import { isActive } from "./board-model.ts"
import { draftOperation, editDraft, emptyDraft } from "./draft.ts"
import {
  BatchAction,
  TasksPanelDef,
  TasksPanelMessage as Message,
} from "./panel-state.ts"
import { TasksPanelView } from "./panel-view.ts"
import { Todos } from "./todos.ts"

export const RefreshTodos = Command.make("RefreshTodos", { args: {} }, () =>
  ListTodos.invalidate().pipe(Effect.as(Component.noop)),
)

export class MutateTodos extends Command.Service<MutateTodos>()(
  "chad-ui/MutateTodos",
  {
    args: { operation: Operation },
    success: Message,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const todos = yield* Todos
      return ({ operation }) =>
        todos.mutate(operation).pipe(
          Effect.match({
            onSuccess: (tasks) =>
              Message.SucceededMutateTodos({ count: tasks.length }),
            onFailure: (error) =>
              Message.FailedMutateTodos({ reason: error.reason }),
          }),
        )
    }),
  ).pipe(Layer.provide(Todos.layer))
}

const triageChange = (task: Todo, action: BatchAction): TriageChange => {
  const target = { id: task.id, expectedRevision: task.revision }
  if (action === "Complete") return TriageChange.Complete(target)
  if (action === "Cancel") return TriageChange.Cancel(target)
  return TriageChange.SetStatus({ ...target, status: action })
}

const prepareChange = TasksPanelDef.update(
  ($, message: typeof Message.Type) => {
    if ($.model.saving || $.model.blocked || $.queries.todos.waiting)
      return $.model
    if (!AsyncResult.isSuccess($.queries.todos)) return $.model
    const tasks = $.queries.todos.value.tasks
    if (message._tag === "ClickedBatch") {
      const selected = tasks.filter(
        (task) =>
          $.model.selected.includes(task.id) &&
          isActive(task) &&
          task.status !== message.action,
      )
      if (selected.length === 0) return $.model
      return $.evolve({
        pending: Operation.Triage({
          changes: selected.map((task) => triageChange(task, message.action)),
        }),
        error: null,
      })
    }
    if (
      message._tag !== "RequestedTaskComplete" &&
      message._tag !== "RequestedTaskCancel" &&
      message._tag !== "RequestedTaskStatus"
    )
      return $.model
    const task = tasks.find((task) => task.id === message.id)
    if (task === undefined || !isActive(task)) return $.model
    const target = { id: task.id, expectedRevision: task.revision }
    if (message._tag === "RequestedTaskComplete") {
      return $.evolve({ pending: Operation.Complete(target), error: null })
    }
    if (message._tag === "RequestedTaskCancel") {
      return $.evolve({ pending: Operation.Cancel(target), error: null })
    }
    if (task.status === message.status) return $.model
    return $.evolve({
      pending: Operation.SetStatus({ ...target, status: message.status }),
      error: null,
    })
  },
)

export const TasksPanelNoDeps = TasksPanelDef.make({
  init: () => ({
    retained: AsyncResult.initial(),
    after: null,
    history: [],
    search: "",
    layout: "board",
    selected: [],
    draft: null,
    pending: null,
    saving: false,
    blocked: false,
    reconciling: false,
    notice: "",
    error: null,
  }),
  update: {
    UpdatedSearch: ($, { search }) => $.evolve({ search }),
    ClickedLayout: ($, { layout }) => $.evolve({ layout }),
    ClickedCapture: ($) => {
      if ($.model.saving || $.model.blocked || $.queries.todos.waiting)
        return $.model
      if (!AsyncResult.isSuccess($.queries.todos)) return $.model
      return $.evolve({ draft: emptyDraft(), pending: null, error: null })
    },
    UpdatedDraft: ($, { draft }) =>
      $.model.saving || $.model.blocked ? $.model : $.evolve({ draft }),
    ClosedEditor: ($) => ($.model.saving ? $.model : $.evolve({ draft: null })),
    SubmittedDraft: ($) => {
      const draft = $.model.draft
      if (
        $.model.saving ||
        $.model.blocked ||
        $.queries.todos.waiting ||
        draft === null
      )
        return $.model
      if (!AsyncResult.isSuccess($.queries.todos)) return $.model
      if (draft.title.trim() === "" || draft.id.trim() === "") return $.model
      return $.evolve({
        saving: true,
        pending: null,
        error: null,
        notice: "",
      }).run(MutateTodos.make({ operation: draftOperation(draft) }))
    },
    RequestedTaskEdit: ($, { id }) => {
      if ($.model.saving || $.model.blocked || $.queries.todos.waiting)
        return $.model
      if (!AsyncResult.isSuccess($.queries.todos)) return $.model
      const task = $.queries.todos.value.tasks.find((task) => task.id === id)
      if (task === undefined) return $.model
      return $.evolve({ draft: editDraft(task), pending: null, error: null })
    },
    ToggledTaskSelection: ($, { id }) => {
      if ($.model.saving || $.model.blocked || $.queries.todos.waiting)
        return $.model
      if (!AsyncResult.isSuccess($.queries.todos)) return $.model
      const task = $.queries.todos.value.tasks.find((task) => task.id === id)
      if (task === undefined || !isActive(task)) return $.model
      const selected = $.model.selected.includes(id)
        ? $.model.selected.filter((candidate) => candidate !== id)
        : [...$.model.selected, id]
      return $.evolve({ selected })
    },
    RequestedTaskComplete: ($) => $.combine(prepareChange),
    RequestedTaskCancel: ($) => $.combine(prepareChange),
    RequestedTaskStatus: ($) => $.combine(prepareChange),
    ClickedBatch: ($) => $.combine(prepareChange),
    ConfirmedChange: ($) => {
      if (
        $.model.saving ||
        $.model.blocked ||
        $.model.pending === null ||
        $.queries.todos.waiting
      )
        return $.model
      if (!AsyncResult.isSuccess($.queries.todos)) return $.model
      return $.evolve({ saving: true, notice: "", error: null }).run(
        MutateTodos.make({ operation: $.model.pending }),
      )
    },
    DismissedChange: ($) =>
      $.model.saving ? $.model : $.evolve({ pending: null }),
    ClickedNext: ($) => {
      if ($.model.saving || $.model.blocked || $.queries.todos.waiting)
        return $.model
      if (
        !AsyncResult.isSuccess($.queries.todos) ||
        $.queries.todos.value.next === null
      )
        return $.model
      return $.evolve({
        after: $.queries.todos.value.next,
        history: [...$.model.history, $.model.after],
        selected: [],
        pending: null,
        draft: null,
      })
    },
    ClickedPrevious: ($) => {
      if (
        $.model.saving ||
        $.model.blocked ||
        $.queries.todos.waiting ||
        $.model.history.length === 0
      )
        return $.model
      return $.evolve({
        after: $.model.history[$.model.history.length - 1] ?? null,
        history: $.model.history.slice(0, -1),
        selected: [],
        pending: null,
        draft: null,
      })
    },
    ClickedRefresh: ($) => {
      if ($.model.saving || $.queries.todos.waiting) return $.model
      const step = $.evolve({
        selected: [],
        pending: null,
        reconciling: $.model.blocked,
      })
      return $.model.blocked && !$.model.reconciling
        ? step
        : step.run(RefreshTodos.make({}))
    },
    ChangedTodos: ($) => {
      if (
        $.model.reconciling &&
        AsyncResult.isFailure($.queries.todos) &&
        !$.queries.todos.waiting
      )
        return $.evolve({ retained: $.queries.todos, reconciling: false })
      if (
        !$.model.reconciling ||
        !AsyncResult.isSuccess($.queries.todos) ||
        $.queries.todos.waiting
      )
        return $.evolve({
          retained: retainedResult($.queries.todos, $.model.retained),
        })
      return $.evolve({
        retained: $.queries.todos,
        blocked: false,
        reconciling: false,
        draft: null,
        error: null,
        notice:
          "Snapshot refreshed and old draft discarded. The previous request was not retried. Inspect saved tasks before making another change.",
      })
    },
    SucceededMutateTodos: ($, { count }) =>
      $.evolve({
        saving: false,
        draft: null,
        pending: null,
        selected: [],
        notice: `${count} task record(s) saved. Refreshing the saved page…`,
      }),
    FailedMutateTodos: ($, { reason }) =>
      $.evolve({
        saving: false,
        pending: null,
        blocked: true,
        error: reason,
        notice: "",
      }),
  },
  view: TasksPanelView,
})

export const TasksPanel = TasksPanelNoDeps.pipe(
  Component.provide([ListTodos.layer, MutateTodos.layer]),
)
