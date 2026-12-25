import type { MemoryAction, MemoryCommandAck } from "#domain/memory"
import { GetMemory } from "#queries/memory"
import { Command, Component, Router } from "@effect/ui"
import { AsyncResult } from "effect/reactivity"
import { retainedResult } from "../lifecycle/refresh.ts"
import { AppRoute } from "../routes.ts"
import { isAddMemoryValid } from "./add-form.ts"
import {
  AddMemoryCommand,
  DebounceMemorySearch,
  RefreshMemory,
  RunMemoryActionCommand,
  ScheduleMemoryPoll,
} from "./commands.ts"
import {
  memoryInputState,
  MemoryPanelDef,
  type MemoryFilters,
} from "./panel-state.ts"
import { MemoryPanelView } from "./panel-view.ts"

const actionNotice = (action: MemoryAction, ack: MemoryCommandAck): string => {
  const verb = {
    keep: "Keep",
    unkeep: "Unkeep",
    retract: "Retract",
    end: "End",
    reopen: "Reopen",
    forget: "Permanent forget",
  }[action]
  return ack.status === "queued"
    ? `${verb} queued for Asphodel. Refreshing…`
    : `${verb} applied.`
}

const syncRoute = (filters: MemoryFilters, history: "push" | "replace") => ({
  patch: {
    q: filters.search.trim(),
    kind: filters.kind,
    project: filters.project.trim(),
    status: filters.status,
    entity: filters.entity.trim(),
  },
  options: { history } as const,
})

export const MemoryPanelNoDeps = MemoryPanelDef.make({
  init: ($) => {
    const search = $.props.route?.search.q ?? ""
    return {
      retained: AsyncResult.initial(),
      search,
      appliedSearch: search,
      kind: $.props.route?.search.kind ?? "all",
      project: $.props.route?.search.project ?? "",
      status: $.props.route?.search.status ?? "live",
      entity: $.props.route?.search.entity ?? "",
      filterSeq: 0,
      pendingFilter: false,
      filtersOpen: false,
      profileOpen: true,
      expandedModels: [],
      addOpen: false,
      addText: "",
      addProject: $.props.route?.search.project ?? "",
      addDate: "",
      submitting: false,
      confirming: null,
      actingId: null,
      pollingSeq: 0,
      notice: "",
      error: null,
    }
  },
  update: {
    UpdatedSearch: ($, { search }) => {
      const seq = $.model.filterSeq + 1
      return $.evolve({
        search,
        filterSeq: seq,
        pendingFilter: true,
      }).run(DebounceMemorySearch.make({ seq }))
    },
    AppliedSearch: ($, { seq }) => {
      if (seq !== $.model.filterSeq || !$.model.pendingFilter) return $.model
      const search = $.model.search.trim()
      const step = $.evolve({
        appliedSearch: search,
        pendingFilter: false,
      })
      return $.props.route === undefined
        ? step
        : step.run(
            Router.patchSearch(AppRoute, $.props.route, { q: search }).pipe(
              Command.asNoop,
            ),
          )
    },
    SubmittedFilters: ($) => {
      const input = memoryInputState($.props, $.model)
      const search = input.search.trim()
      const step = $.evolve({
        search,
        appliedSearch: search,
        filterSeq: $.model.filterSeq + 1,
        pendingFilter: false,
      })
      return $.props.route === undefined
        ? step
        : step.run(
            Router.patchSearch(AppRoute, $.props.route, { q: search }).pipe(
              Command.asNoop,
            ),
          )
    },
    OpenedFilters: ($) => $.evolve({ filtersOpen: true }),
    ClosedFilters: ($) => $.evolve({ filtersOpen: false }),
    PickedKind: ($, { kind }) => {
      const input = memoryInputState($.props, $.model)
      const next: MemoryFilters = { ...input, kind }
      const step = $.evolve({
        kind,
        appliedSearch: input.search.trim(),
        pendingFilter: false,
      })
      if ($.props.route === undefined) return step
      const { patch, options } = syncRoute(next, "push")
      return step.run(
        Router.patchSearch(AppRoute, $.props.route, patch, options).pipe(
          Command.asNoop,
        ),
      )
    },
    PickedProject: ($, { project }) => {
      const input = memoryInputState($.props, $.model)
      const clean = project.trim()
      const next: MemoryFilters = { ...input, project: clean }
      const step = $.evolve({
        project: clean,
        appliedSearch: input.search.trim(),
        pendingFilter: false,
      })
      if ($.props.route === undefined) return step
      const { patch, options } = syncRoute(next, "push")
      return step.run(
        Router.patchSearch(AppRoute, $.props.route, patch, options).pipe(
          Command.asNoop,
        ),
      )
    },
    ClickedProjectPill: ($, { project }) => {
      const input = memoryInputState($.props, $.model)
      const nextProject = input.project.trim() === project ? "" : project
      const next: MemoryFilters = { ...input, project: nextProject }
      const step = $.evolve({
        project: nextProject,
        appliedSearch: input.search.trim(),
        pendingFilter: false,
      })
      if ($.props.route === undefined) return step
      const { patch, options } = syncRoute(next, "push")
      return step.run(
        Router.patchSearch(AppRoute, $.props.route, patch, options).pipe(
          Command.asNoop,
        ),
      )
    },
    PickedStatus: ($, { status }) => {
      const input = memoryInputState($.props, $.model)
      const next: MemoryFilters = { ...input, status }
      const step = $.evolve({
        status,
        appliedSearch: input.search.trim(),
        pendingFilter: false,
      })
      if ($.props.route === undefined) return step
      const { patch, options } = syncRoute(next, "push")
      return step.run(
        Router.patchSearch(AppRoute, $.props.route, patch, options).pipe(
          Command.asNoop,
        ),
      )
    },
    UpdatedEntity: ($, { entity }) => {
      const input = memoryInputState($.props, $.model)
      const next: MemoryFilters = { ...input, entity }
      const step = $.evolve({
        entity,
        appliedSearch: input.search.trim(),
        pendingFilter: false,
      })
      if ($.props.route === undefined) return step
      const { patch, options } = syncRoute(next, "replace")
      return step.run(
        Router.patchSearch(AppRoute, $.props.route, patch, options).pipe(
          Command.asNoop,
        ),
      )
    },
    PickedEntity: ($, { entity }) => {
      const input = memoryInputState($.props, $.model)
      const clean = entity.trim()
      const next: MemoryFilters = { ...input, entity: clean }
      const step = $.evolve({
        entity: clean,
        appliedSearch: input.search.trim(),
        pendingFilter: false,
      })
      if ($.props.route === undefined) return step
      const { patch, options } = syncRoute(next, "push")
      return step.run(
        Router.patchSearch(AppRoute, $.props.route, patch, options).pipe(
          Command.asNoop,
        ),
      )
    },
    ClickedClearFilters: ($) => {
      const reset: MemoryFilters = {
        search: "",
        kind: "all",
        project: "",
        status: "live",
        entity: "",
      }
      const step = $.evolve({
        search: "",
        appliedSearch: "",
        kind: "all",
        project: "",
        status: "live",
        entity: "",
        filterSeq: $.model.filterSeq + 1,
        pendingFilter: false,
        filtersOpen: false,
      })
      if ($.props.route === undefined) return step
      const { patch, options } = syncRoute(reset, "push")
      return step.run(
        Router.patchSearch(AppRoute, $.props.route, patch, options).pipe(
          Command.asNoop,
        ),
      )
    },
    ClickedRefresh: ($) =>
      $.queries.memory.waiting || $.model.submitting
        ? $.model
        : $.run(RefreshMemory.make({})),
    ChangedMemory: ($) => {
      const nextRetained = retainedResult($.queries.memory, $.model.retained)
      const hasPending =
        !$.queries.memory.waiting &&
        AsyncResult.isSuccess($.queries.memory) &&
        $.queries.memory.value.pendingCommands.length > 0 &&
        $.props.active !== false
      if (!hasPending) {
        return $.evolve({ retained: nextRetained })
      }
      const seq = $.model.pollingSeq + 1
      return $.evolve({
        retained: nextRetained,
        pollingSeq: seq,
      }).run(ScheduleMemoryPoll.make({ seq }))
    },
    PolledPending: ($, { seq }) => {
      if (
        seq !== $.model.pollingSeq ||
        $.props.active === false ||
        $.queries.memory.waiting
      ) {
        return $.model
      }
      return $.run(RefreshMemory.make({}))
    },
    ToggledProfile: ($) => $.evolve({ profileOpen: !$.model.profileOpen }),
    ToggledSecondaryModel: ($, { id }) => {
      const exists = $.model.expandedModels.includes(id)
      const expandedModels = exists
        ? $.model.expandedModels.filter((entry) => entry !== id)
        : [...$.model.expandedModels, id]
      return $.evolve({ expandedModels })
    },
    OpenedAddForm: ($) => {
      const activeProject = memoryInputState($.props, $.model).project.trim()
      return $.evolve({
        addOpen: true,
        addProject: $.model.addProject || activeProject,
        error: null,
        notice: "",
      })
    },
    ClosedAddForm: ($) =>
      $.model.submitting
        ? $.model
        : $.evolve({
            addOpen: false,
            error: null,
          }),
    UpdatedAddText: ($, { text }) => $.evolve({ addText: text, error: null }),
    UpdatedAddProject: ($, { project }) =>
      $.evolve({ addProject: project, error: null }),
    UpdatedAddDate: ($, { date }) => $.evolve({ addDate: date, error: null }),
    SubmittedAddForm: ($) => {
      if (
        $.model.submitting ||
        !isAddMemoryValid({
          text: $.model.addText,
          project: $.model.addProject,
          date: $.model.addDate,
        })
      ) {
        return $.model
      }
      const project = $.model.addProject.trim()
      const date = $.model.addDate.trim()
      return $.evolve({
        submitting: true,
        error: null,
        notice: "",
      }).run(
        AddMemoryCommand.make({
          input: {
            text: $.model.addText.trim(),
            project: project === "" ? null : project,
            ...(date !== "" ? { referenceDate: date } : {}),
          },
        }),
      )
    },
    AddedMemory: ($, { ack }) => {
      const seq = $.model.pollingSeq + 1
      const notice =
        ack.status === "queued"
          ? "Memory queued for extraction. Refreshing…"
          : "Memory added."
      const base = $.evolve({
        submitting: false,
        addOpen: false,
        addText: "",
        addDate: "",
        error: null,
        notice,
        pollingSeq: ack.status === "queued" ? seq : $.model.pollingSeq,
      }).run(RefreshMemory.make({}))
      return ack.status === "queued"
        ? base.run(ScheduleMemoryPoll.make({ seq }))
        : base
    },
    RequestedAction: ($, { memoryId, action }) => {
      if ($.model.actingId !== null || $.model.submitting) return $.model
      return $.evolve({
        actingId: memoryId,
        confirming: null,
        error: null,
        notice: "",
      }).run(RunMemoryActionCommand.make({ memoryId, action }))
    },
    RequestedConfirmation: ($, { memoryId, action }) => {
      if ($.model.actingId !== null || $.model.submitting) return $.model
      return $.evolve({
        confirming: { memoryId, action },
        error: null,
      })
    },
    CancelledConfirmation: ($) => $.evolve({ confirming: null }),
    ConfirmedAction: ($) => {
      if (
        $.model.confirming === null ||
        $.model.actingId !== null ||
        $.model.submitting
      ) {
        return $.model
      }
      const { memoryId, action } = $.model.confirming
      return $.evolve({
        actingId: memoryId,
        confirming: null,
        error: null,
        notice: "",
      }).run(RunMemoryActionCommand.make({ memoryId, action }))
    },
    AppliedAction: ($, { action, ack }) => {
      const seq = $.model.pollingSeq + 1
      const base = $.evolve({
        actingId: null,
        confirming: null,
        error: null,
        notice: actionNotice(action, ack),
        pollingSeq: ack.status === "queued" ? seq : $.model.pollingSeq,
      }).run(RefreshMemory.make({}))
      return ack.status === "queued"
        ? base.run(ScheduleMemoryPoll.make({ seq }))
        : base
    },
    FailedMutation: ($, { message }) =>
      $.evolve({
        submitting: false,
        actingId: null,
        error: message,
        notice: "",
      }),
  },
  view: MemoryPanelView,
})

export const MemoryPanel = MemoryPanelNoDeps.pipe(
  Component.provide([
    GetMemory.layer,
    AddMemoryCommand.layer,
    RunMemoryActionCommand.layer,
  ]),
)
