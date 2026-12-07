import {
  Entity,
  FailureReason,
  Filters,
  Neighborhood,
  Operation,
  Page,
  Snapshot,
  Project,
} from "#domain/catalog"
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { RefreshProps } from "../lifecycle/refresh.ts"
import { ReadCatalog } from "#queries/read-catalog"

export const ProjectDraft = Schema.Struct({
  editing: Schema.Boolean,
  id: Schema.String,
  name: Schema.String,
  description: Schema.String,
})
export const TagDraft = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
})
export const EdgeDraft = Schema.Struct({
  kind: Schema.Literals(["relates_to", "implements", "depends_on"]),
  targetKind: Entity.fields.kind,
  targetId: Schema.String,
})
export const Message = UiSchema.TaggedEnum({
  ChangedCatalog: {},
  Loaded: { snapshot: Snapshot, page: Page },
  FailedRead: { reason: FailureReason },
  UpdatedFilters: { filters: Filters },
  SubmittedFilters: {},
  ResetFilters: {},
  ClickedNext: {},
  ClickedFirst: {},
  ClickedRefresh: {},
  Selected: { entity: Entity },
  LoadedNeighborhood: { root: Entity, neighborhood: Neighborhood },
  UpdatedProject: { draft: ProjectDraft },
  NewProject: {},
  EditProject: { id: Schema.String },
  SubmittedProject: {},
  ClosedProject: {},
  ReconciledProject: {},
  UpdatedTag: { draft: TagDraft },
  SubmittedTag: {},
  UpdatedAssociation: { projectId: Schema.String, tagId: Schema.String },
  AttachedProject: {},
  AttachedTag: {},
  UpdatedEdge: { draft: EdgeDraft },
  AttachedEdge: {},
  RequestedMutation: { operation: Operation },
  Saved: { snapshot: Snapshot },
  FailedSave: { reason: FailureReason },
})
export const Model = Schema.Struct({
  filters: Filters,
  applied: Filters,
  after: Schema.NullOr(Schema.String),
  snapshot: Schema.NullOr(Snapshot),
  page: Schema.NullOr(Page),
  root: Schema.NullOr(Entity),
  neighborhood: Schema.NullOr(Neighborhood),
  projectDraft: Schema.NullOr(ProjectDraft),
  projectBaseline: Schema.NullOr(Project),
  tagDraft: TagDraft,
  associationProject: Schema.String,
  associationTag: Schema.String,
  edgeDraft: EdgeDraft,
  loading: Schema.Boolean,
  saving: Schema.Boolean,
  pending: Schema.NullOr(Operation),
  blocked: Schema.Boolean,
  readFailed: Schema.Boolean,
  reconciling: Schema.Boolean,
  filterError: Schema.String,
  error: Schema.NullOr(FailureReason),
  notice: Schema.String,
})
export const Def = Html.component({
  name: "CatalogPanel",
  props: RefreshProps,
  model: Model,
  message: Message,
  queries: {
    catalog: {
      query: ReadCatalog,
      args: ({ model, props }) =>
        props.active !== false &&
        !model.saving &&
        (!model.blocked || model.reconciling || model.loading)
          ? { filters: model.applied, after: model.after }
          : undefined,
      onChange: () => Message.ChangedCatalog(),
    },
  },
})
