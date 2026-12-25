import { Operation } from "#domain/note"
import { ListNotes } from "#queries/list-notes"
import { GetMemory } from "#queries/memory"
import { Command, Component, Router } from "@effect/ui"
import { Effect, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { retainedResult } from "../lifecycle/refresh.ts"
import { AppRoute } from "../routes.ts"
import {
  LoadNote,
  MutateNotes,
  RefreshNotes,
  RefreshNotesMemory,
  ScheduleNotesMemoryPoll,
  SyncNoteToMemory,
  UnsyncNoteFromMemory,
} from "./commands.ts"
import {
  editDraft,
  emptyDraft,
  isDraftValid,
  isValidIdentifier,
  operationOf,
} from "./draft.ts"
import { Def, Message, Model, noteInputState } from "./panel-state.ts"
import { View } from "./panel-view.ts"

const unavailable = (model: typeof Model.Type) =>
  model.saving || model.blocked || model.loadingId !== null

const DebounceNoteFilters = Command.make(
  "DebounceNoteFilters",
  { args: { seq: Schema.Natural } },
  ({ seq }) =>
    Effect.sleep("200 millis").pipe(Effect.as(Message.AppliedFilters({ seq }))),
)

const CopyNoteMarkdown = Command.make(
  "CopyNoteMarkdown",
  { args: { body: Schema.String } },
  ({ body }) =>
    Effect.tryPromise(() => navigator.clipboard.writeText(body)).pipe(
      Effect.ignore,
      Effect.as(Message.CopiedNote()),
    ),
)

const changeState = Def.update(($, message) => {
  if (
    unavailable($.model) ||
    $.queries.notes.waiting ||
    !AsyncResult.isSuccess($.queries.notes) ||
    $.model.note === null
  )
    return $.model
  const note = $.model.note
  const target = { id: note.id, expectedRevision: note.revision }
  if (message._tag === "ClickedArchive" && note.state === "active") {
    return $.evolve({ saving: true, error: null, notice: "" }).run(
      MutateNotes.make({ operation: Operation.Archive(target) }),
    )
  }
  if (message._tag === "ClickedRestore" && note.state === "archived") {
    return $.evolve({ saving: true, error: null, notice: "" }).run(
      MutateNotes.make({ operation: Operation.Restore(target) }),
    )
  }
  return $.model
})

export const NotesPanelNoDeps = Def.make({
  init: ($) => {
    const search = $.props.route?.search.q ?? ""
    const project = $.props.route?.search.project ?? ""
    const initialNoteId = $.props.route?.search.note.trim() ?? ""
    const loadInitial = initialNoteId !== "" && isValidIdentifier(initialNoteId)
    const model: typeof Model.Type = {
      retained: AsyncResult.initial(),
      memoryRetained: AsyncResult.initial(),
      search,
      project,
      appliedSearch: search,
      appliedProject: project,
      filterSeq: 0,
      pendingFilter: false,
      state: $.props.route?.search.state ?? "active",
      filtersOpen: false,
      knownProjects: project !== "" ? [project] : [],
      after: null,
      history: [],
      note: null,
      readerMode: "rendered",
      copied: false,
      loadingId: loadInitial ? initialNoteId : null,
      draft: null,
      saving: false,
      blocked: false,
      reconciling: false,
      error: null,
      notice: "",
      memorySyncingId: null,
      memoryPendingKind: null,
      memoryNotice: "",
      memoryError: null,
      memoryPollSeq: 0,
    }
    return loadInitial
      ? $.set(model).run(LoadNote.make({ id: initialNoteId }))
      : model
  },
  update: {
    UpdatedSearch: ($, { search }) => {
      if (unavailable($.model)) return $.model
      const input = noteInputState($.props, $.model)
      const seq = $.model.filterSeq + 1
      return $.evolve({
        search,
        project: input.project,
        filterSeq: seq,
        pendingFilter: true,
        error: null,
      }).run(DebounceNoteFilters.make({ seq }))
    },
    UpdatedProject: ($, { project }) => {
      if (unavailable($.model)) return $.model
      const input = noteInputState($.props, $.model)
      const seq = $.model.filterSeq + 1
      return $.evolve({
        search: input.search,
        project,
        filterSeq: seq,
        pendingFilter: true,
        error: null,
      }).run(DebounceNoteFilters.make({ seq }))
    },
    PickedProject: ($, { project }) => {
      if (unavailable($.model)) return $.model
      const input = noteInputState($.props, $.model)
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
        error: null,
      })
      return $.props.route === undefined
        ? step
        : step.run(
            Router.patchSearch(
              AppRoute,
              $.props.route,
              { q: search, project: clean, state: input.state },
              { history: "push" },
            ).pipe(Command.asNoop),
          )
    },
    ClickedProjectPill: ($, { project }) => {
      if (unavailable($.model)) return $.model
      const input = noteInputState($.props, $.model)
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
        error: null,
      })
      return $.props.route === undefined
        ? step
        : step.run(
            Router.patchSearch(
              AppRoute,
              $.props.route,
              { q: search, project: nextProject, state: input.state },
              { history: "push" },
            ).pipe(Command.asNoop),
          )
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
        error: null,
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
    UpdatedState: ($, { state }) => {
      if (unavailable($.model)) return $.model
      const input = noteInputState($.props, $.model)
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
        error: null,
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
    SubmittedFilters: ($) => {
      if (unavailable($.model) || $.queries.notes.waiting) return $.model
      const input = noteInputState($.props, $.model)
      const search = input.search.trim()
      const project = input.project.trim()
      const step = $.evolve({
        search,
        project,
        appliedSearch: search,
        appliedProject: project,
        filterSeq: $.model.filterSeq + 1,
        pendingFilter: false,
        after: null,
        history: [],
        error: null,
      })
      return $.props.route === undefined
        ? step
        : step.run(
            Router.patchSearch(AppRoute, $.props.route, {
              q: search,
              project,
              state: input.state,
            }).pipe(Command.asNoop),
          )
    },
    ToggledFilters: ($) => $.evolve({ filtersOpen: !$.model.filtersOpen }),
    ClickedClearFilters: ($) => {
      if (unavailable($.model)) return $.model
      const step = $.evolve({
        search: "",
        project: "",
        appliedSearch: "",
        appliedProject: "",
        filterSeq: $.model.filterSeq + 1,
        pendingFilter: false,
        state: "active",
        filtersOpen: false,
        after: null,
        history: [],
        error: null,
      })
      return $.props.route === undefined
        ? step
        : step.run(
            Router.patchSearch(
              AppRoute,
              $.props.route,
              { q: "", project: "", state: "active" },
              { history: "push" },
            ).pipe(Command.asNoop),
          )
    },
    ClickedNext: ($) => {
      if (
        unavailable($.model) ||
        $.queries.notes.waiting ||
        !AsyncResult.isSuccess($.queries.notes) ||
        $.queries.notes.value.next === null
      )
        return $.model
      return $.evolve({
        after: $.queries.notes.value.next,
        history: [...$.model.history, $.model.after],
        note: null,
        draft: null,
      })
    },
    ClickedPrevious: ($) => {
      if (
        unavailable($.model) ||
        $.queries.notes.waiting ||
        $.model.history.length === 0
      )
        return $.model
      return $.evolve({
        after: $.model.history[$.model.history.length - 1] ?? null,
        history: $.model.history.slice(0, -1),
        note: null,
        draft: null,
      })
    },
    ClickedCapture: ($) => {
      if (
        unavailable($.model) ||
        $.queries.notes.waiting ||
        !AsyncResult.isSuccess($.queries.notes)
      )
        return $.model
      const step = $.evolve({
        draft: emptyDraft(),
        note: null,
        error: null,
        notice: "",
      })
      return $.props.route === undefined
        ? step
        : step.run(
            Router.patchSearch(AppRoute, $.props.route, { note: "" }).pipe(
              Command.asNoop,
            ),
          )
    },
    OpenedNote: ($, { id }) => {
      if (
        unavailable($.model) ||
        $.queries.notes.waiting ||
        !AsyncResult.isSuccess($.queries.notes) ||
        !$.queries.notes.value.notes.some((note) => note.id === id)
      )
        return $.model
      const step = $.evolve({
        loadingId: id,
        note: null,
        copied: false,
        draft: null,
        error: null,
        notice: "",
        memoryNotice: "",
        memoryError: null,
      }).run(LoadNote.make({ id }))
      return $.props.route === undefined
        ? step
        : step.run(
            Router.patchSearch(
              AppRoute,
              $.props.route,
              { note: id },
              { history: "push" },
            ).pipe(Command.asNoop),
          )
    },
    ClosedReader: ($) => {
      if ($.model.saving) return $.model
      const step = $.evolve({
        note: null,
        draft: null,
        copied: false,
        memoryNotice: "",
        memoryError: null,
      })
      return $.props.route === undefined
        ? step
        : step.run(
            Router.patchSearch(
              AppRoute,
              $.props.route,
              { note: "" },
              { history: "push" },
            ).pipe(Command.asNoop),
          )
    },
    ClickedReaderMode: ($, { mode }) => $.evolve({ readerMode: mode }),
    ClickedCopyNote: ($) =>
      $.model.note === null
        ? $.model
        : $.evolve({ copied: true }).run(
            CopyNoteMarkdown.make({ body: $.model.note.body }),
          ),
    CopiedNote: ($) => $.model,
    LoadedNote: ($, { id, note }) =>
      $.model.loadingId === id ? $.evolve({ loadingId: null, note }) : $.model,
    FailedLoad: ($, { id, reason }) =>
      $.model.loadingId === id
        ? $.evolve({ loadingId: null, error: reason })
        : $.model,
    ClickedEdit: ($) => {
      if (
        unavailable($.model) ||
        $.queries.notes.waiting ||
        !AsyncResult.isSuccess($.queries.notes) ||
        $.model.note === null
      )
        return $.model
      return $.evolve({ draft: editDraft($.model.note), error: null })
    },
    UpdatedDraft: ($, { draft }) =>
      unavailable($.model)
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
      if (
        unavailable($.model) ||
        $.queries.notes.waiting ||
        !AsyncResult.isSuccess($.queries.notes) ||
        $.model.draft === null ||
        !isDraftValid($.model.draft)
      )
        return $.model
      return $.evolve({ saving: true, error: null, notice: "" }).run(
        MutateNotes.make({ operation: operationOf($.model.draft) }),
      )
    },
    ClickedArchive: ($) => $.combine(changeState),
    ClickedRestore: ($) => $.combine(changeState),
    SavedNote: ($, { note }) => {
      const step = $.evolve({
        saving: false,
        draft: null,
        note,
        notice: "Note saved. Refreshing saved summaries…",
      })
      return $.props.route === undefined
        ? step
        : step.run(
            Router.patchSearch(AppRoute, $.props.route, { note: note.id }).pipe(
              Command.asNoop,
            ),
          )
    },
    FailedSave: ($, { reason }) =>
      $.evolve({
        saving: false,
        blocked: reason !== "invalid_input",
        error: reason,
        notice: "",
      }),
    ClickedRefresh: ($) => {
      if (
        $.model.saving ||
        $.model.loadingId !== null ||
        $.queries.notes.waiting
      )
        return $.model
      const step = $.evolve({ reconciling: true })
      return $.model.blocked && !$.model.reconciling
        ? step
        : step.run(RefreshNotes.make({}))
    },
    ChangedNotes: ($) => {
      const projects = new Set($.model.knownProjects)
      if (AsyncResult.isSuccess($.queries.notes)) {
        for (const note of $.queries.notes.value.notes) {
          if (note.project !== null && note.project !== "") {
            projects.add(note.project)
          }
        }
      }
      const knownProjects = [...projects].sort((a, b) => a.localeCompare(b))
      if (
        $.model.reconciling &&
        AsyncResult.isFailure($.queries.notes) &&
        !$.queries.notes.waiting
      )
        return $.evolve({
          retained: $.queries.notes,
          reconciling: false,
          knownProjects,
        })
      if (
        !$.model.reconciling ||
        $.queries.notes.waiting ||
        !AsyncResult.isSuccess($.queries.notes)
      )
        return $.evolve({
          retained: retainedResult($.queries.notes, $.model.retained),
          knownProjects,
        })
      return $.evolve({
        retained: $.queries.notes,
        knownProjects,
        blocked: false,
        reconciling: false,
        draft: null,
        note: null,
        error: null,
        notice:
          "Summaries refreshed and old draft discarded. No request was retried. Open the saved note to inspect its full content.",
      })
    },
    ChangedMemory: ($) => {
      const nextRetained = retainedResult(
        $.queries.memory,
        $.model.memoryRetained,
      )
      const hasPendingSync =
        !$.queries.memory.waiting &&
        AsyncResult.isSuccess($.queries.memory) &&
        $.props.active !== false &&
        ($.queries.memory.value.syncedNotes.some(
          (entry) => entry.pending !== null,
        ) ||
          $.queries.memory.value.pendingCommands.length > 0)
      if (!hasPendingSync) {
        return $.evolve({ memoryRetained: nextRetained })
      }
      const seq = $.model.memoryPollSeq + 1
      return $.evolve({
        memoryRetained: nextRetained,
        memoryPollSeq: seq,
      }).run(ScheduleNotesMemoryPoll.make({ seq }))
    },
    ClickedSyncMemory: ($) => {
      const note = $.model.note
      if (
        unavailable($.model) ||
        note === null ||
        note.state !== "active" ||
        $.model.memorySyncingId !== null
      ) {
        return $.model
      }
      return $.evolve({
        memorySyncingId: note.id,
        memoryPendingKind: "sync",
        memoryNotice: "",
        memoryError: null,
      }).run(SyncNoteToMemory.make({ noteId: note.id }))
    },
    ClickedUnsyncMemory: ($) => {
      const note = $.model.note
      if (
        unavailable($.model) ||
        note === null ||
        $.model.memorySyncingId !== null
      ) {
        return $.model
      }
      return $.evolve({
        memorySyncingId: note.id,
        memoryPendingKind: "unsync",
        memoryNotice: "",
        memoryError: null,
      }).run(UnsyncNoteFromMemory.make({ noteId: note.id }))
    },
    SyncedNoteToMemory: ($, { ack }) => {
      const seq = $.model.memoryPollSeq + 1
      const notice =
        ack.status === "queued"
          ? "Note queued to sync with memory."
          : "Note synced to memory."
      const base = $.evolve({
        memorySyncingId: null,
        memoryPendingKind: null,
        memoryNotice: notice,
        memoryError: null,
        memoryPollSeq: ack.status === "queued" ? seq : $.model.memoryPollSeq,
      }).run(RefreshNotesMemory.make({}))
      return ack.status === "queued"
        ? base.run(ScheduleNotesMemoryPoll.make({ seq }))
        : base
    },
    UnsyncedNoteFromMemory: ($, { ack }) => {
      const seq = $.model.memoryPollSeq + 1
      const notice =
        ack.status === "queued"
          ? "Note queued to be removed from memory."
          : "Note removed from memory."
      const base = $.evolve({
        memorySyncingId: null,
        memoryPendingKind: null,
        memoryNotice: notice,
        memoryError: null,
        memoryPollSeq: ack.status === "queued" ? seq : $.model.memoryPollSeq,
      }).run(RefreshNotesMemory.make({}))
      return ack.status === "queued"
        ? base.run(ScheduleNotesMemoryPoll.make({ seq }))
        : base
    },
    FailedMemorySync: ($, { message }) =>
      $.evolve({
        memorySyncingId: null,
        memoryPendingKind: null,
        memoryNotice: "",
        memoryError: message,
      }),
    PolledMemorySync: ($, { seq }) => {
      if (
        seq !== $.model.memoryPollSeq ||
        $.props.active === false ||
        $.queries.memory.waiting
      ) {
        return $.model
      }
      return $.run(RefreshNotesMemory.make({}))
    },
  },
  view: View,
})
export const NotesPanel = NotesPanelNoDeps.pipe(
  Component.provide([
    ListNotes.layer,
    LoadNote.layer,
    MutateNotes.layer,
    GetMemory.layer,
    SyncNoteToMemory.layer,
    UnsyncNoteFromMemory.layer,
  ]),
)
