import {
  MemoryAction,
  MemoryCommandAck,
  MemoryKindFilter,
  MemorySnapshot,
  MemoryStatusFilter,
  type MemoryItem,
} from "#domain/memory"
import { ReadFailure } from "#domain/projection"
import { GetMemory } from "#queries/memory"
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { RefreshProps } from "../lifecycle/refresh.ts"
import { MemoryRoute } from "../routes.ts"

export const ConfirmableAction = Schema.Literals(["retract", "forget"])
export type ConfirmableAction = typeof ConfirmableAction.Type

export const PendingConfirmation = Schema.Struct({
  memoryId: Schema.String,
  action: ConfirmableAction,
})
export type PendingConfirmation = typeof PendingConfirmation.Type

export const MemoryMessage = UiSchema.TaggedEnum({
  UpdatedSearch: { search: Schema.String },
  AppliedSearch: { seq: Schema.Natural },
  SubmittedFilters: {},
  OpenedFilters: {},
  ClosedFilters: {},
  PickedKind: { kind: MemoryKindFilter },
  PickedProject: { project: Schema.String },
  ClickedProjectPill: { project: Schema.String },
  PickedStatus: { status: MemoryStatusFilter },
  UpdatedEntity: { entity: Schema.String },
  PickedEntity: { entity: Schema.String },
  ClickedClearFilters: {},
  ClickedRefresh: {},
  ChangedMemory: {},
  PolledPending: { seq: Schema.Natural },
  ToggledProfile: {},
  ToggledSecondaryModel: { id: Schema.String },
  OpenedAddForm: {},
  ClosedAddForm: {},
  UpdatedAddText: { text: Schema.String },
  UpdatedAddProject: { project: Schema.String },
  UpdatedAddDate: { date: Schema.String },
  SubmittedAddForm: {},
  AddedMemory: { ack: MemoryCommandAck },
  RequestedAction: { memoryId: Schema.String, action: MemoryAction },
  RequestedConfirmation: {
    memoryId: Schema.String,
    action: ConfirmableAction,
  },
  CancelledConfirmation: {},
  ConfirmedAction: {},
  AppliedAction: {
    memoryId: Schema.String,
    action: MemoryAction,
    ack: MemoryCommandAck,
  },
  FailedMutation: { message: Schema.String },
})

export const MemoryPanelProps = Schema.Struct({
  ...RefreshProps.fields,
  route: Schema.optionalKey(MemoryRoute),
})
export type MemoryPanelProps = typeof MemoryPanelProps.Type

export const MemoryModel = Schema.Struct({
  retained: AsyncResult.Schema({ success: MemorySnapshot, error: ReadFailure }),
  search: Schema.String,
  appliedSearch: Schema.String,
  kind: MemoryKindFilter,
  project: Schema.String,
  status: MemoryStatusFilter,
  entity: Schema.String,
  filterSeq: Schema.Natural,
  pendingFilter: Schema.Boolean,
  filtersOpen: Schema.Boolean,
  profileOpen: Schema.Boolean,
  expandedModels: Schema.Array(Schema.String),
  addOpen: Schema.Boolean,
  addText: Schema.String,
  addProject: Schema.String,
  addDate: Schema.String,
  submitting: Schema.Boolean,
  confirming: Schema.NullOr(PendingConfirmation),
  actingId: Schema.NullOr(Schema.String),
  pollingSeq: Schema.Natural,
  notice: Schema.String,
  error: Schema.NullOr(Schema.String),
})

export interface MemoryFilters {
  readonly search: string
  readonly kind: MemoryKindFilter
  readonly project: string
  readonly status: MemoryStatusFilter
  readonly entity: string
}

export const memoryAppliedFilters = (
  props: MemoryPanelProps,
  model: typeof MemoryModel.Type,
): MemoryFilters =>
  props.route !== undefined
    ? {
        search: props.route.search.q,
        kind: props.route.search.kind,
        project: props.route.search.project,
        status: props.route.search.status,
        entity: props.route.search.entity,
      }
    : {
        search: model.appliedSearch,
        kind: model.kind,
        project: model.project,
        status: model.status,
        entity: model.entity,
      }

export const memoryInputState = (
  props: MemoryPanelProps,
  model: typeof MemoryModel.Type,
): MemoryFilters => {
  const applied = memoryAppliedFilters(props, model)
  return {
    ...applied,
    search: model.pendingFilter ? model.search : applied.search,
  }
}

export const filterMemories = (
  snapshot: MemorySnapshot,
  filters: MemoryFilters,
): ReadonlyArray<MemoryItem> => {
  const needle = filters.search.trim().toLowerCase()
  const project = filters.project.trim()
  const entity = filters.entity.trim().toLowerCase()
  const citedForEntity = new Set<string>()
  if (entity !== "") {
    for (const model of snapshot.models) {
      if (model.entity !== null && model.entity.toLowerCase() === entity) {
        for (const id of model.cites) {
          citedForEntity.add(id)
        }
      }
    }
  }
  return snapshot.memories.filter((item) => {
    if (filters.status !== "all" && item.status !== filters.status) {
      return false
    }
    if (filters.kind !== "all" && item.kind !== filters.kind) {
      return false
    }
    if (project !== "" && item.project !== project) {
      return false
    }
    if (entity !== "") {
      const matchesEntity =
        citedForEntity.has(item.id) ||
        item.sentence.toLowerCase().includes(entity) ||
        item.source.toLowerCase().includes(entity) ||
        (item.project !== null && item.project.toLowerCase() === entity)
      if (!matchesEntity) return false
    }
    if (needle !== "") {
      const haystack = [
        item.sentence,
        item.kind,
        item.phase,
        item.source,
        item.project ?? "",
        item.sourceNoteTitle ?? "",
        item.sourceNoteId ?? "",
        item.id,
      ]
        .join(" ")
        .toLowerCase()
      if (!haystack.includes(needle)) return false
    }
    return true
  })
}

export const MemoryPanelDef = Html.component({
  name: "MemoryPanel",
  props: MemoryPanelProps,
  model: MemoryModel,
  message: MemoryMessage,
  queries: {
    memory: {
      query: GetMemory,
      args: ({ props }) => (props.active !== false ? {} : undefined),
      onChange: () => MemoryMessage.ChangedMemory(),
    },
  },
})
