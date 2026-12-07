import type { Schema } from "effect"
import type * as Shared from "../../src/plugins/todos/CatalogModel.ts"
import * as Catalog from "../src/domain/catalog.ts"

export const catalogSchemas = {
  entity: Catalog.Entity satisfies Schema.Schema<Shared.Entity>,
  project: Catalog.Project satisfies Schema.Schema<Shared.Project>,
  snapshot: Catalog.Snapshot satisfies Schema.Schema<Shared.Snapshot>,
  nodes: Catalog.Page.fields.nodes satisfies Schema.Schema<
    ReadonlyArray<Shared.Node>
  >,
  relationships: Catalog.Snapshot.fields.relationships satisfies Schema.Schema<
    ReadonlyArray<Shared.Relationship>
  >,
  page: Catalog.Page satisfies Schema.Schema<typeof Shared.Page.Type>,
  neighborhood: Catalog.Neighborhood satisfies Schema.Schema<
    typeof Shared.Neighborhood.Type
  >,
  query: Catalog.QueryInput satisfies Schema.Schema<Shared.Query>,
}
