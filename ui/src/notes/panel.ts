import { Operation } from "#domain/note"
import { ListNotes } from "#queries/list-notes"
import { Component } from "@effect/ui"
import { AsyncResult } from "effect/reactivity"
import { retainedResult } from "../lifecycle/refresh.ts"
import { LoadNote, MutateNotes, RefreshNotes } from "./commands.ts"
import { editDraft, emptyDraft, operationOf } from "./draft.ts"
import { Def, Model } from "./panel-state.ts"
import { View } from "./panel-view.ts"

const unavailable = (model: typeof Model.Type) =>
  model.saving || model.blocked || model.loadingId !== null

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
  init: () => ({
    retained: AsyncResult.initial(),
    search: "",
    project: "",
    state: "active",
    appliedSearch: "",
    appliedProject: "",
    appliedState: "active",
    after: null,
    history: [],
    note: null,
    loadingId: null,
    draft: null,
    saving: false,
    blocked: false,
    reconciling: false,
    error: null,
    notice: "",
  }),
  update: {
    UpdatedSearch: ($, { search }) =>
      unavailable($.model) ? $.model : $.evolve({ search }),
    UpdatedProject: ($, { project }) =>
      unavailable($.model) ? $.model : $.evolve({ project }),
    UpdatedState: ($, { state }) =>
      unavailable($.model) ? $.model : $.evolve({ state }),
    SubmittedFilters: ($) => {
      if (unavailable($.model) || $.queries.notes.waiting) return $.model
      return $.evolve({
        appliedSearch: $.model.search.trim(),
        appliedProject: $.model.project.trim(),
        appliedState: $.model.state,
        after: null,
        history: [],
        note: null,
        draft: null,
        error: null,
      })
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
      return $.evolve({
        draft: emptyDraft(),
        note: null,
        error: null,
        notice: "",
      })
    },
    OpenedNote: ($, { id }) => {
      if (
        unavailable($.model) ||
        $.queries.notes.waiting ||
        !AsyncResult.isSuccess($.queries.notes) ||
        !$.queries.notes.value.notes.some((note) => note.id === id)
      )
        return $.model
      return $.evolve({
        loadingId: id,
        note: null,
        draft: null,
        error: null,
        notice: "",
      }).run(LoadNote.make({ id }))
    },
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
      unavailable($.model) ? $.model : $.evolve({ draft }),
    ClosedEditor: ($) => ($.model.saving ? $.model : $.evolve({ draft: null })),
    SubmittedDraft: ($) => {
      if (
        unavailable($.model) ||
        $.queries.notes.waiting ||
        !AsyncResult.isSuccess($.queries.notes) ||
        $.model.draft === null ||
        $.model.draft.title.trim() === "" ||
        $.model.draft.id.trim() === ""
      )
        return $.model
      return $.evolve({ saving: true, error: null, notice: "" }).run(
        MutateNotes.make({ operation: operationOf($.model.draft) }),
      )
    },
    ClickedArchive: ($) => $.combine(changeState),
    ClickedRestore: ($) => $.combine(changeState),
    SavedNote: ($, { note }) =>
      $.evolve({
        saving: false,
        draft: null,
        note,
        notice: "Note saved. Refreshing saved summaries…",
      }),
    FailedSave: ($, { reason }) =>
      $.evolve({
        saving: false,
        blocked: true,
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
      if (
        $.model.reconciling &&
        AsyncResult.isFailure($.queries.notes) &&
        !$.queries.notes.waiting
      )
        return $.evolve({ retained: $.queries.notes, reconciling: false })
      if (
        !$.model.reconciling ||
        $.queries.notes.waiting ||
        !AsyncResult.isSuccess($.queries.notes)
      )
        return $.evolve({
          retained: retainedResult($.queries.notes, $.model.retained),
        })
      return $.evolve({
        retained: $.queries.notes,
        blocked: false,
        reconciling: false,
        draft: null,
        note: null,
        error: null,
        notice:
          "Summaries refreshed and old draft discarded. No request was retried. Open the saved note to inspect its full content.",
      })
    },
  },
  view: View,
})
export const NotesPanel = NotesPanelNoDeps.pipe(
  Component.provide([ListNotes.layer, LoadNote.layer, MutateNotes.layer]),
)
