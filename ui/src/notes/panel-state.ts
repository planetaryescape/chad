import { FailureReason, FilterState, Note, Page } from "#domain/note"
import { ListNotes } from "#queries/list-notes"
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { RefreshProps } from "../lifecycle/refresh.ts"
import { Draft } from "./draft.ts"

export const Message = UiSchema.TaggedEnum({
  UpdatedSearch: { search: Schema.String },
  UpdatedProject: { project: Schema.String },
  UpdatedState: { state: FilterState },
  SubmittedFilters: {},
  ClickedNext: {},
  ClickedPrevious: {},
  ClickedRefresh: {},
  ChangedNotes: {},
  ClickedCapture: {},
  OpenedNote: { id: Schema.String },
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
})
export const Model = Schema.Struct({
  retained: AsyncResult.Schema({ success: Page, error: FailureReason }),
  search: Schema.String,
  project: Schema.String,
  state: FilterState,
  appliedSearch: Schema.String,
  appliedProject: Schema.String,
  appliedState: FilterState,
  after: Schema.NullOr(Schema.String),
  history: Schema.Array(Schema.NullOr(Schema.String)),
  note: Schema.NullOr(Note),
  loadingId: Schema.NullOr(Schema.String),
  draft: Schema.NullOr(Draft),
  saving: Schema.Boolean,
  blocked: Schema.Boolean,
  reconciling: Schema.Boolean,
  error: Schema.NullOr(FailureReason),
  notice: Schema.String,
})
export const Def = Html.component({
  name: "NotesPanel",
  props: RefreshProps,
  model: Model,
  message: Message,
  queries: {
    notes: {
      query: ListNotes,
      args: ({ model, props }) =>
        props.active !== false &&
        !model.saving &&
        (!model.blocked || model.reconciling)
          ? {
              query: model.appliedSearch,
              project: model.appliedProject,
              state: model.appliedState,
              after: model.after,
            }
          : undefined,
      onChange: () => Message.ChangedNotes(),
    },
  },
})
