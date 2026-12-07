import {
  Operation,
  QueryInput,
  queryInput,
  sameEntity,
  type Filters,
} from "#domain/catalog"
import { Component } from "@effect/ui"
import { Option, Schema } from "effect"
import { LoadCatalog, LoadNeighborhood, MutateCatalog } from "./commands.ts"
import { Def, Model } from "./panel-state.ts"
import { View } from "./panel-view.ts"
import { projectNeedsReview } from "./project-draft.ts"

const initialFilters: Filters = {
  query: "",
  projectId: "",
  tagId: "",
  legacyProject: "",
  state: "active",
  kind: "all",
}
const unavailable = (model: typeof Model.Type) =>
  model.loading ||
  model.saving ||
  model.blocked ||
  model.readFailed ||
  model.snapshot === null

const mutate = Def.update(($, message) => {
  const model = $.model
  if (unavailable(model) || model.snapshot === null) return model
  const expectedRevision = model.snapshot.revision
  let operation: Operation
  switch (message._tag) {
    case "RequestedMutation":
      if (message.operation.expectedRevision !== expectedRevision) return model
      operation = message.operation
      break
    case "SubmittedProject": {
      if (projectNeedsReview(model)) return model
      const draft = model.projectDraft
      if (draft === null || draft.id.trim() === "" || draft.name.trim() === "")
        return model
      const fields = {
        expectedRevision,
        id: draft.id.trim(),
        name: draft.name.trim(),
        description: draft.description,
      }
      operation = draft.editing
        ? Operation["project-edit"](fields)
        : Operation["project-create"](fields)
      break
    }
    case "SubmittedTag":
      if (model.tagDraft.id.trim() === "" || model.tagDraft.name.trim() === "")
        return model
      operation = Operation["tag-create"]({
        expectedRevision,
        id: model.tagDraft.id.trim(),
        name: model.tagDraft.name.trim(),
      })
      break
    case "AttachedProject":
      if (
        model.root === null ||
        model.root.kind === "project" ||
        model.associationProject === ""
      )
        return model
      operation = Operation["project-attach"]({
        expectedRevision,
        entity: { kind: model.root.kind, id: model.root.id },
        projectId: model.associationProject,
      })
      break
    case "AttachedTag":
      if (model.root === null || model.associationTag === "") return model
      operation = Operation["tag-attach"]({
        expectedRevision,
        entity: model.root,
        tagId: model.associationTag,
      })
      break
    case "AttachedEdge": {
      if (model.root === null || model.edgeDraft.targetId.trim() === "")
        return model
      const to = {
        kind: model.edgeDraft.targetKind,
        id: model.edgeDraft.targetId.trim(),
      }
      if (sameEntity(model.root, to)) return model
      if (
        model.edgeDraft.kind === "implements" &&
        (model.root.kind !== "task" || to.kind !== "note")
      )
        return model
      if (
        model.edgeDraft.kind === "depends_on" &&
        (model.root.kind !== "task" || to.kind !== "task")
      )
        return model
      operation = Operation["relationship-attach"]({
        expectedRevision,
        kind: model.edgeDraft.kind,
        from: model.root,
        to,
      })
      break
    }
    default:
      return model
  }
  return $.evolve({
    saving: true,
    pending: operation,
    error: null,
    notice: "",
  }).run(MutateCatalog.make({ operation }))
})

export const CatalogPanelNoDeps = Def.make({
  init: ($) =>
    $.set({
      filters: initialFilters,
      applied: initialFilters,
      after: null,
      snapshot: null,
      page: null,
      root: null,
      neighborhood: null,
      projectDraft: null,
      projectBaseline: null,
      tagDraft: { id: "", name: "" },
      associationProject: "",
      associationTag: "",
      edgeDraft: { kind: "relates_to", targetKind: "note", targetId: "" },
      loading: true,
      saving: false,
      pending: null,
      blocked: false,
      readFailed: false,
      reconciling: false,
      filterError: "",
      error: null,
      notice: "",
    }).run(LoadCatalog.make({ filters: initialFilters, after: null })),
  update: {
    Loaded: ($, { snapshot, page }) =>
      $.evolve({
        snapshot,
        page,
        loading: false,
        blocked: $.model.blocked && !$.model.reconciling,
        readFailed: false,
        reconciling: false,
        error: $.model.blocked && !$.model.reconciling ? $.model.error : null,
        root: null,
        neighborhood: null,
      }),
    FailedRead: ($, { reason }) =>
      $.evolve({
        loading: false,
        readFailed: true,
        reconciling: false,
        error: reason,
      }),
    UpdatedFilters: ($, { filters }) =>
      $.model.loading || $.model.saving
        ? $.model
        : $.evolve({ filters, filterError: "" }),
    SubmittedFilters: ($) => {
      if ($.model.loading || $.model.saving) return $.model
      if (
        Option.isNone(
          Schema.decodeUnknownOption(QueryInput)(
            queryInput($.model.filters, null),
          ),
        )
      )
        return $.evolve({
          filterError:
            "Search must be at most 200 characters. Legacy labels and project/tag IDs must be valid identifiers without spaces.",
        })
      return $.evolve({
        applied: $.model.filters,
        after: null,
        loading: true,
        root: null,
        neighborhood: null,
        filterError: "",
      }).run(LoadCatalog.make({ filters: $.model.filters, after: null }))
    },
    ResetFilters: ($) => {
      if ($.model.loading || $.model.saving) return $.model
      return $.evolve({
        filters: initialFilters,
        applied: initialFilters,
        after: null,
        loading: true,
        root: null,
        neighborhood: null,
        filterError: "",
      }).run(LoadCatalog.make({ filters: initialFilters, after: null }))
    },
    ClickedNext: ($) => {
      if (unavailable($.model) || $.model.page?.next == null) return $.model
      const after = $.model.page.next
      return $.evolve({
        after,
        loading: true,
        root: null,
        neighborhood: null,
      }).run(LoadCatalog.make({ filters: $.model.applied, after }))
    },
    ClickedFirst: ($) => {
      if (unavailable($.model)) return $.model
      return $.evolve({
        after: null,
        loading: true,
        root: null,
        neighborhood: null,
      }).run(LoadCatalog.make({ filters: $.model.applied, after: null }))
    },
    ClickedRefresh: ($) => {
      if ($.model.loading || $.model.saving) return $.model
      return $.evolve({
        loading: true,
        reconciling: true,
        notice: "Refreshing saved records. No change was retried.",
      }).run(
        LoadCatalog.make({ filters: $.model.applied, after: $.model.after }),
      )
    },
    Selected: ($, { entity }) => {
      if (unavailable($.model)) return $.model
      return $.evolve({ root: entity, neighborhood: null, loading: true }).run(
        LoadNeighborhood.make({ root: entity }),
      )
    },
    LoadedNeighborhood: ($, { root, neighborhood }) =>
      $.model.root !== null && sameEntity($.model.root, root)
        ? $.evolve({ neighborhood, loading: false })
        : $.model,
    NewProject: ($) =>
      unavailable($.model) || $.model.projectDraft !== null
        ? $.model
        : $.evolve({
            projectDraft: { editing: false, id: "", name: "", description: "" },
          }),
    EditProject: ($, { id }) => {
      if (unavailable($.model) || $.model.projectDraft !== null) return $.model
      const project = $.model.snapshot?.projects.find(
        (project) => project.id === id,
      )
      if (project === undefined) return $.model
      return $.evolve({
        projectBaseline: project,
        projectDraft: {
          editing: true,
          id,
          name: project.name,
          description: project.description,
        },
      })
    },
    UpdatedProject: ($, { draft }) =>
      unavailable($.model) ? $.model : $.evolve({ projectDraft: draft }),
    ClosedProject: ($) =>
      $.model.saving
        ? $.model
        : $.evolve({ projectDraft: null, projectBaseline: null }),
    ReconciledProject: ($) => {
      if (
        unavailable($.model) ||
        $.model.projectDraft === null ||
        !projectNeedsReview($.model)
      )
        return $.model
      const project = $.model.snapshot?.projects.find(
        (project) => project.id === $.model.projectDraft?.id,
      )
      if (project === undefined) return $.model
      return $.evolve({
        projectBaseline: project,
        projectDraft: {
          editing: true,
          id: project.id,
          name: project.name,
          description: project.description,
        },
        notice:
          "Draft discarded by request. The editor now contains the current saved project.",
      })
    },
    UpdatedTag: ($, { draft }) =>
      unavailable($.model) ? $.model : $.evolve({ tagDraft: draft }),
    UpdatedAssociation: ($, { projectId, tagId }) =>
      unavailable($.model)
        ? $.model
        : $.evolve({
            associationProject: projectId,
            associationTag: tagId,
          }),
    UpdatedEdge: ($, { draft }) =>
      unavailable($.model) ? $.model : $.evolve({ edgeDraft: draft }),
    SubmittedProject: ($) => $.combine(mutate),
    SubmittedTag: ($) => $.combine(mutate),
    AttachedProject: ($) => $.combine(mutate),
    AttachedTag: ($) => $.combine(mutate),
    AttachedEdge: ($) => $.combine(mutate),
    RequestedMutation: ($) => $.combine(mutate),
    Saved: ($, { snapshot }) =>
      $.evolve({
        snapshot,
        saving: false,
        loading: true,
        pending: null,
        projectDraft:
          $.model.pending?._tag === "project-create" ||
          $.model.pending?._tag === "project-edit"
            ? null
            : $.model.projectDraft,
        projectBaseline:
          $.model.pending?._tag === "project-create" ||
          $.model.pending?._tag === "project-edit"
            ? null
            : $.model.projectBaseline,
        tagDraft:
          $.model.pending?._tag === "tag-create"
            ? { id: "", name: "" }
            : $.model.tagDraft,
        notice:
          snapshot.revision === $.model.snapshot?.revision
            ? "No change needed. The saved catalog already matches."
            : "Catalog saved. Refreshing memberships and relationships.",
      }).run(
        LoadCatalog.make({ filters: $.model.applied, after: $.model.after }),
      ),
    FailedSave: ($, { reason }) =>
      $.evolve({
        saving: false,
        pending: null,
        blocked: true,
        error: reason,
        notice: "",
      }),
  },
  view: View,
})
export const CatalogPanel = CatalogPanelNoDeps.pipe(
  Component.provide([
    LoadCatalog.layer,
    LoadNeighborhood.layer,
    MutateCatalog.layer,
  ]),
)
