import {
  MemoryCommandAck,
  MemoryNotePending,
  MemorySnapshot,
} from "#domain/memory"
import { FailureReason, FilterState, Note, Page } from "#domain/note"
import { ReadFailure } from "#domain/projection"
import { ListNotes } from "#queries/list-notes"
import { GetMemory } from "#queries/memory"
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { RefreshProps } from "../lifecycle/refresh.ts"
import { NotesRoute } from "../routes.ts"
import { Draft, isValidIdentifier } from "./draft.ts"

export const Message = UiSchema.TaggedEnum({
  UpdatedSearch: { search: Schema.String },
  UpdatedProject: { project: Schema.String },
  PickedProject: { project: Schema.String },
  ClickedProjectPill: { project: Schema.String },
  UpdatedState: { state: FilterState },
  AppliedFilters: { seq: Schema.Natural },
  SubmittedFilters: {},
  ToggledFilters: {},
  ClickedClearFilters: {},
  ClickedNext: {},
  ClickedPrevious: {},
  ClickedRefresh: {},
  ChangedNotes: {},
  ClickedCapture: {},
  OpenedNote: { id: Schema.String },
  ClosedReader: {},
  ClickedReaderMode: { mode: Schema.Literals(["rendered", "source"]) },
  ClickedCopyNote: {},
  CopiedNote: {},
  LoadedNote: { id: Schema.String, note: Note },
  FailedLoad: { id: Schema.String, reason: FailureReason },
  ClickedEdit: {},
  UpdatedDraft: { draft: Draft },
  ClosedEditor: {},
  SubmittedDraft: {},
  ClickedArchive: {},
  ClickedRestore: {},
  SavedNote: { note: Note },
  FailedSave: { reason: FailureReason },
  ChangedMemory: {},
  ClickedSyncMemory: {},
  ClickedUnsyncMemory: {},
  SyncedNoteToMemory: { noteId: Schema.String, ack: MemoryCommandAck },
  UnsyncedNoteFromMemory: { noteId: Schema.String, ack: MemoryCommandAck },
  FailedMemorySync: { message: Schema.String },
  PolledMemorySync: { seq: Schema.Natural },
})

export const NotesPanelProps = Schema.Struct({
  ...RefreshProps.fields,
  route: Schema.optionalKey(NotesRoute),
})
export type NotesPanelProps = typeof NotesPanelProps.Type

export const Model = Schema.Struct({
  retained: AsyncResult.Schema({ success: Page, error: FailureReason }),
  memoryRetained: AsyncResult.Schema({
    success: MemorySnapshot,
    error: ReadFailure,
  }),
  search: Schema.String,
  project: Schema.String,
  appliedSearch: Schema.String,
  appliedProject: Schema.String,
  filterSeq: Schema.Natural,
  pendingFilter: Schema.Boolean,
  state: FilterState,
  filtersOpen: Schema.Boolean,
  knownProjects: Schema.Array(Schema.String),
  after: Schema.NullOr(Schema.String),
  history: Schema.Array(Schema.NullOr(Schema.String)),
  note: Schema.NullOr(Note),
  readerMode: Schema.Literals(["rendered", "source"]),
  copied: Schema.Boolean,
  loadingId: Schema.NullOr(Schema.String),
  draft: Schema.NullOr(Draft),
  saving: Schema.Boolean,
  blocked: Schema.Boolean,
  reconciling: Schema.Boolean,
  error: Schema.NullOr(FailureReason),
  notice: Schema.String,
  memorySyncingId: Schema.NullOr(Schema.String),
  memoryPendingKind: Schema.NullOr(MemoryNotePending),
  memoryNotice: Schema.String,
  memoryError: Schema.NullOr(Schema.String),
  memoryPollSeq: Schema.Natural,
})

export const noteAppliedFilters = (
  props: NotesPanelProps,
  model: typeof Model.Type,
) =>
  props.route !== undefined
    ? {
        search: props.route.search.q,
        project: props.route.search.project,
        state: props.route.search.state,
      }
    : {
        search: model.appliedSearch,
        project: model.appliedProject,
        state: model.state,
      }

export const noteInputState = (
  props: NotesPanelProps,
  model: typeof Model.Type,
) => {
  const applied = noteAppliedFilters(props, model)
  return {
    ...applied,
    search: model.pendingFilter ? model.search : applied.search,
    project: model.pendingFilter ? model.project : applied.project,
  }
}

export const projectFilterValid = (value: string) =>
  value.trim() === "" || isValidIdentifier(value)

export const Def = Html.component({
  name: "NotesPanel",
  props: NotesPanelProps,
  model: Model,
  message: Message,
  queries: {
    notes: {
      query: ListNotes,
      args: ({ model, props }) => {
        const applied = noteAppliedFilters(props, model)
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
      onChange: () => Message.ChangedNotes(),
    },
    memory: {
      query: GetMemory,
      args: ({ props }) => (props.active !== false ? {} : undefined),
      onChange: () => Message.ChangedMemory(),
    },
  },
})
