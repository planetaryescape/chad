import { Effect, Result, Schema } from "effect"
import { Tool, Toolkit } from "effect/ai"
import * as Messages from "../../Messages.ts"
import { Catalog } from "./Catalog.ts"
import * as C from "./CatalogModel.ts"

const strictParameters = <S extends Schema.Codec<unknown, unknown>>(
  schema: S,
) => {
  const parse = Schema.decodeResult(schema, { onExcessProperty: "error" })
  return Schema.Record(Schema.String, Schema.Unknown)
    .check(
      Schema.makeFilter((input) => Result.isSuccess(parse(input)), {
        message: "Invalid catalog parameters",
        toJsonSchema: () =>
          Schema.toJsonSchemaDocument(schema, { onExcessProperty: "error" })
            .schema,
      }),
    )
    .pipe(Schema.decodeTo(schema))
}

export const tools = Toolkit.make(
  Tool.make("catalog_get", {
    description: Messages.catalogTools.get,
    parameters: strictParameters(C.Get),
    success: C.Snapshot,
    failure: C.CatalogError,
  }).annotate(Tool.Strict, true),
  Tool.make("catalog_query", {
    description: Messages.catalogTools.query,
    parameters: strictParameters(C.Query),
    success: C.Page,
    failure: C.CatalogError,
  }).annotate(Tool.Strict, true),
  Tool.make("catalog_neighborhood", {
    description: Messages.catalogTools.neighborhood,
    parameters: strictParameters(C.NeighborhoodInput),
    success: C.Neighborhood,
    failure: C.CatalogError,
  }).annotate(Tool.Strict, true),
  Tool.make("catalog_project_create", {
    description: Messages.catalogTools.createProject,
    parameters: strictParameters(C.CreateProject),
    success: C.Snapshot,
    failure: C.CatalogError,
  }).annotate(Tool.Strict, true),
  Tool.make("catalog_project_edit", {
    description: Messages.catalogTools.editProject,
    parameters: strictParameters(C.CreateProject),
    success: C.Snapshot,
    failure: C.CatalogError,
  }).annotate(Tool.Strict, true),
  Tool.make("catalog_project_archive", {
    description: Messages.catalogTools.archiveProject,
    parameters: strictParameters(C.ProjectTarget),
    success: C.Snapshot,
    failure: C.CatalogError,
  }).annotate(Tool.Strict, true),
  Tool.make("catalog_project_restore", {
    description: Messages.catalogTools.restoreProject,
    parameters: strictParameters(C.ProjectTarget),
    success: C.Snapshot,
    failure: C.CatalogError,
  }).annotate(Tool.Strict, true),
  Tool.make("catalog_tag_create", {
    description: Messages.catalogTools.createTag,
    parameters: strictParameters(C.CreateTag),
    success: C.Snapshot,
    failure: C.CatalogError,
  }).annotate(Tool.Strict, true),
  Tool.make("catalog_tag_rename", {
    description: Messages.catalogTools.renameTag,
    parameters: strictParameters(C.CreateTag),
    success: C.Snapshot,
    failure: C.CatalogError,
  }).annotate(Tool.Strict, true),
  Tool.make("catalog_project_attach", {
    description: Messages.catalogTools.attachProject,
    parameters: strictParameters(C.ProjectAssociation),
    success: C.Snapshot,
    failure: C.CatalogError,
  }).annotate(Tool.Strict, true),
  Tool.make("catalog_project_detach", {
    description: Messages.catalogTools.detachProject,
    parameters: strictParameters(C.ProjectAssociation),
    success: C.Snapshot,
    failure: C.CatalogError,
  }).annotate(Tool.Strict, true),
  Tool.make("catalog_tag_attach", {
    description: Messages.catalogTools.attachTag,
    parameters: strictParameters(C.TagAssociation),
    success: C.Snapshot,
    failure: C.CatalogError,
  }).annotate(Tool.Strict, true),
  Tool.make("catalog_tag_detach", {
    description: Messages.catalogTools.detachTag,
    parameters: strictParameters(C.TagAssociation),
    success: C.Snapshot,
    failure: C.CatalogError,
  }).annotate(Tool.Strict, true),
  Tool.make("catalog_relationship_attach", {
    description: Messages.catalogTools.attachRelationship,
    parameters: strictParameters(C.RelationshipAssociation),
    success: C.Snapshot,
    failure: C.CatalogError,
  }).annotate(Tool.Strict, true),
  Tool.make("catalog_relationship_detach", {
    description: Messages.catalogTools.detachRelationship,
    parameters: strictParameters(C.RelationshipAssociation),
    success: C.Snapshot,
    failure: C.CatalogError,
  }).annotate(Tool.Strict, true),
  Tool.make("catalog_legacy_map", {
    description: Messages.catalogTools.mapLegacyProject,
    parameters: strictParameters(C.LegacyAssociation),
    success: C.Snapshot,
    failure: C.CatalogError,
  }).annotate(Tool.Strict, true),
  Tool.make("catalog_legacy_unmap", {
    description: Messages.catalogTools.unmapLegacyProject,
    parameters: strictParameters(C.LegacyAssociation),
    success: C.Snapshot,
    failure: C.CatalogError,
  }).annotate(Tool.Strict, true),
)

export const handlers = tools.toLayer(
  Effect.gen(function* () {
    const catalog = yield* Catalog
    return tools.of({
      catalog_get: catalog.get,
      catalog_query: catalog.query,
      catalog_neighborhood: catalog.neighborhood,
      catalog_project_create: catalog.createProject,
      catalog_project_edit: catalog.editProject,
      catalog_project_archive: catalog.archiveProject,
      catalog_project_restore: catalog.restoreProject,
      catalog_tag_create: catalog.createTag,
      catalog_tag_rename: catalog.renameTag,
      catalog_project_attach: catalog.attachProject,
      catalog_project_detach: catalog.detachProject,
      catalog_tag_attach: catalog.attachTag,
      catalog_tag_detach: catalog.detachTag,
      catalog_relationship_attach: catalog.attachRelationship,
      catalog_relationship_detach: catalog.detachRelationship,
      catalog_legacy_map: catalog.mapLegacyProject,
      catalog_legacy_unmap: catalog.unmapLegacyProject,
    })
  }),
)
