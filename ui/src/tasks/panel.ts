import { Operation, TriageChange, type Todo } from "#domain/todo"
import { ListTodos } from "#queries/list-todos"
import { Command, Component, Router } from "@effect/ui"
import { Effect, Layer, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { retainedResult } from "../lifecycle/refresh.ts"
import { AppRoute } from "../routes.ts"
import { isActive } from "./board-model.ts"
import { draftOperation, editDraft, emptyDraft, isDraftValid } from "./draft.ts"
import {
  BatchAction,
  TasksPanelDef,
  TasksPanelMessage as Message,
  taskInputState,
} from "./panel-state.ts"
import { TasksPanelView } from "./panel-view.ts"
import { Todos } from "./todos.ts"

export const RefreshTodos = Command.make("RefreshTodos", { args: {} }, () =>
  ListTodos.invalidate().pipe(Effect.as(Component.noop)),
)

const DebounceTaskFilters = Command.make(
  "DebounceTaskFilters",
  { args: { seq: Schema.Natural } },
  ({ seq }) =>
    Effect.sleep("200 millis").pipe(Effect.as(Message.AppliedFilters({ seq }))),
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
  init: ($) => {
    const search = $.props.route?.search.q ?? ""
    const project = $.props.route?.search.project ?? ""
    return {
      retained: AsyncResult.initial(),
      after: null,
      history: [],
      search,
      project,
      appliedSearch: search,
      appliedProject: project,
      filterSeq: 0,
      pendingFilter: false,
      state: $.props.route?.search.state ?? "all",
      priority: $.props.route?.search.priority ?? "all",
      sort: $.props.route?.search.sort ?? "priority",
      layout: $.props.route?.search.layout ?? "board",
      filtersOpen: false,
      displayOpen: false,
      hiddenColumns: ["cancelled"],
      knownProjects: project !== "" ? [project] : [],
      selected: [],
      draft: null,
      pending: null,
      saving: false,
      blocked: false,
      reconciling: false,
      notice: "",
      error: null,
    }
  },
  update: {
    UpdatedSearch: ($, { search }) => {
      const input = taskInputState($.props, $.model)
      const seq = $.model.filterSeq + 1
      return $.evolve({
        search,
        project: input.project,
        filterSeq: seq,
        pendingFilter: true,
      }).run(DebounceTaskFilters.make({ seq }))
    },
    UpdatedProject: ($, { project }) => {
      const input = taskInputState($.props, $.model)
      const seq = $.model.filterSeq + 1
      return $.evolve({
        search: input.search,
        project,
        filterSeq: seq,
        pendingFilter: true,
      }).run(DebounceTaskFilters.make({ seq }))
    },
    AppliedFilters: ($, { seq }) => {
      if (seq !== $.model.filterSeq || !$.model.pendingFilter) return $.model
      const search = $.model.search.trim()
      const project = $.model.project.trim()
      const step = $.evolve({
        appliedSearch: search,
        appliedProject: project,
        pendingFilter: false,
        after: null,
        history: [],
        selected: [],
        pending: null,
      })
      return $.props.route === undefined
        ? step
        : step.run(
            Router.patchSearch(AppRoute, $.props.route, {
              q: search,
              project,
            }).pipe(Command.asNoop),
          )
    },
    SubmittedFilters: ($) => {
      const input = taskInputState($.props, $.model)
      const search = input.search.trim()
      const project = input.project.trim()
      const seq = $.model.filterSeq + 1
      const step = $.evolve({
        search,
        project,
        appliedSearch: search,
        appliedProject: project,
        filterSeq: seq,
        pendingFilter: false,
        after: null,
        history: [],
        selected: [],
        pending: null,
      })
      return $.props.route === undefined
        ? step
        : step.run(
            Router.patchSearch(AppRoute, $.props.route, {
              q: search,
              project,
            }).pipe(Command.asNoop),
          )
    },
    ClickedState: ($, { state }) => {
      const input = taskInputState($.props, $.model)
      const search = input.search.trim()
      const project = input.project.trim()
      const step = $.evolve({
        search,
        project,
        appliedSearch: search,
        appliedProject: project,
        filterSeq: $.model.filterSeq + 1,
        pendingFilter: false,
        state,
        after: null,
        history: [],
        selected: [],
        pending: null,
      })
      return $.props.route === undefined
        ? step
        : step.run(
            Router.patchSearch(
              AppRoute,
              $.props.route,
              { q: search, project, state },
              { history: "push" },
            ).pipe(Command.asNoop),
          )
    },
    ClickedLayout: ($, { layout }) => {
      const step = $.evolve({ layout })
      return $.props.route === undefined
        ? step
        : step.run(
            Router.patchSearch(
              AppRoute,
              $.props.route,
              { layout },
              { history: "push" },
            ).pipe(Command.asNoop),
          )
    },
    OpenedFilters: ($) => $.evolve({ filtersOpen: true, displayOpen: false }),
    ClosedFilters: ($) => $.evolve({ filtersOpen: false }),
    OpenedDisplay: ($) => $.evolve({ displayOpen: true, filtersOpen: false }),
    ClosedDisplay: ($) => $.evolve({ displayOpen: false }),
    ToggledColumn: ($, { status }) =>
      $.evolve({
        hiddenColumns: $.model.hiddenColumns.includes(status)
          ? $.model.hiddenColumns.filter((entry) => entry !== status)
          : [...$.model.hiddenColumns, status],
      }),
    ResetColumns: ($) => $.evolve({ hiddenColumns: [] }),
    PickedProject: ($, { project }) => {
      const input = taskInputState($.props, $.model)
      const search = input.search.trim()
      const clean = project.trim()
      const step = $.evolve({
        search,
        project: clean,
        appliedSearch: search,
        appliedProject: clean,
        filterSeq: $.model.filterSeq + 1,
        pendingFilter: false,
        after: null,
        history: [],
        selected: [],
        pending: null,
      })
      return $.props.route === undefined
        ? step
        : step.run(
            Router.patchSearch(
              AppRoute,
              $.props.route,
              { q: search, project: clean },
              { history: "push" },
            ).pipe(Command.asNoop),
          )
    },
    ClickedProjectPill: ($, { project }) => {
      const input = taskInputState($.props, $.model)
      const nextProject = input.project.trim() === project ? "" : project
      const search = input.search.trim()
      const step = $.evolve({
        search,
        project: nextProject,
        appliedSearch: search,
        appliedProject: nextProject,
        filterSeq: $.model.filterSeq + 1,
        pendingFilter: false,
        after: null,
        history: [],
        selected: [],
        pending: null,
      })
      return $.props.route === undefined
        ? step
        : step.run(
            Router.patchSearch(
              AppRoute,
              $.props.route,
              { q: search, project: nextProject },
              { history: "push" },
            ).pipe(Command.asNoop),
          )
    },
    PickedPriority: ($, { priority }) => {
      const step = $.evolve({ priority, selected: [], pending: null })
      return $.props.route === undefined
        ? step
        : step.run(
            Router.patchSearch(
              AppRoute,
              $.props.route,
              { priority },
              { history: "push" },
            ).pipe(Command.asNoop),
          )
    },
    ClickedPriorityPill: ($, { priority }) => {
      const current = $.props.route?.search.priority ?? $.model.priority
      const nextPriority = current === priority ? "all" : priority
      const step = $.evolve({
        priority: nextPriority,
        selected: [],
        pending: null,
      })
      return $.props.route === undefined
        ? step
        : step.run(
            Router.patchSearch(
              AppRoute,
              $.props.route,
              { priority: nextPriority },
              { history: "push" },
            ).pipe(Command.asNoop),
          )
    },
    PickedSort: ($, { sort }) => {
      const step = $.evolve({ sort })
      return $.props.route === undefined
        ? step
        : step.run(
            Router.patchSearch(
              AppRoute,
              $.props.route,
              { sort },
              { history: "push" },
            ).pipe(Command.asNoop),
          )
    },
    ClickedClearFilters: ($) => {
      const step = $.evolve({
        search: "",
        project: "",
        appliedSearch: "",
        appliedProject: "",
        filterSeq: $.model.filterSeq + 1,
        pendingFilter: false,
        state: "all",
        priority: "all",
        filtersOpen: false,
        after: null,
        history: [],
        selected: [],
        pending: null,
      })
      return $.props.route === undefined
        ? step
        : step.run(
            Router.patchSearch(
              AppRoute,
              $.props.route,
              { q: "", project: "", state: "all", priority: "all" },
              { history: "push" },
            ).pipe(Command.asNoop),
          )
    },
    ClickedClearSelection: ($) => $.evolve({ selected: [], pending: null }),
    ClickedCapture: ($) => {
      if ($.model.saving || $.model.blocked || $.queries.todos.waiting)
        return $.model
      if (!AsyncResult.isSuccess($.queries.todos)) return $.model
      return $.evolve({ draft: emptyDraft(), pending: null, error: null })
    },
    UpdatedDraft: ($, { draft }) =>
      $.model.saving || $.model.blocked
        ? $.model
        : $.evolve({
            draft,
            error: $.model.error === "invalid_input" ? null : $.model.error,
          }),
    ClosedEditor: ($) =>
      $.model.saving
        ? $.model
        : $.evolve({
            draft: null,
            error: $.model.error === "invalid_input" ? null : $.model.error,
          }),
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
      if (!isDraftValid(draft)) return $.model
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
      if (task === undefined || !isActive(task)) return $.model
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
      ) {
        const nextRetained = retainedResult($.queries.todos, $.model.retained)
        if (
          AsyncResult.isSuccess($.queries.todos) &&
          !$.queries.todos.waiting
        ) {
          const activeIds = new Set(
            $.queries.todos.value.tasks.filter(isActive).map((task) => task.id),
          )
          const selected = $.model.selected.filter((id) => activeIds.has(id))
          const projects = new Set($.model.knownProjects)
          for (const task of $.queries.todos.value.tasks) {
            if (task.project !== null && task.project !== "") {
              projects.add(task.project)
            }
          }
          return $.evolve({
            retained: nextRetained,
            selected,
            knownProjects: [...projects].sort((a, b) => a.localeCompare(b)),
          })
        }
        return $.evolve({ retained: nextRetained })
      }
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
        notice: `${count} task record(s) saved. Refreshing…`,
      }),
    FailedMutateTodos: ($, { reason }) =>
      $.evolve({
        saving: false,
        pending: null,
        blocked: reason !== "invalid_input",
        error: reason,
        notice: "",
      }),
  },
  view: TasksPanelView,
})

export const TasksPanel = TasksPanelNoDeps.pipe(
  Component.provide([ListTodos.layer, MutateTodos.layer]),
)
