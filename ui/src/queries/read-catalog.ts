import { FailureReason, Filters, Page, Snapshot } from "#domain/catalog"
import { Query } from "@effect/ui"
import { Effect, Layer, Schema } from "effect"
import { Catalog } from "../catalog/catalog.ts"
import { refreshPolicy } from "../lifecycle/refresh.ts"

export class ReadCatalog extends Query.Service<ReadCatalog>()(
  "chad-ui/ReadCatalog",
  {
    args: {
      filters: Filters,
      after: Schema.NullOr(Schema.String),
    },
    success: Schema.Struct({
      snapshot: Snapshot,
      page: Page,
    }),
    error: FailureReason,
    ...refreshPolicy,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const catalog = yield* Catalog
      return ({ filters, after }) =>
        Effect.gen(function* () {
          const snapshot = yield* catalog.get()
          const page = yield* catalog.query(filters, after)
          return { snapshot, page }
        }).pipe(Effect.mapError((error) => error.reason))
    }),
  ).pipe(Layer.provide(Catalog.layer))
}
