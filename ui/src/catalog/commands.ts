import { Entity, Filters, Operation } from "#domain/catalog"
import { Command } from "@effect/ui"
import { Effect, Layer, Schema } from "effect"
import { Catalog } from "./catalog.ts"
import { Message } from "./panel-state.ts"

export class LoadCatalog extends Command.Service<LoadCatalog>()(
  "chad-ui/LoadCatalog",
  {
    args: { filters: Filters, after: Schema.NullOr(Schema.String) },
    success: Message,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const catalog = yield* Catalog
      return ({ filters, after }) =>
        Effect.gen(function* () {
          const snapshot = yield* catalog.get()
          const page = yield* catalog.query(filters, after)
          return Message.Loaded({ snapshot, page })
        }).pipe(
          Effect.catch((error) =>
            Effect.succeed(Message.FailedRead({ reason: error.reason })),
          ),
        )
    }),
  ).pipe(Layer.provide(Catalog.layer))
}
export class LoadNeighborhood extends Command.Service<LoadNeighborhood>()(
  "chad-ui/LoadNeighborhood",
  {
    args: { root: Entity },
    success: Message,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const catalog = yield* Catalog
      return ({ root }) =>
        catalog.neighborhood(root).pipe(
          Effect.match({
            onSuccess: (neighborhood) =>
              Message.LoadedNeighborhood({ root, neighborhood }),
            onFailure: (error) => Message.FailedRead({ reason: error.reason }),
          }),
        )
    }),
  ).pipe(Layer.provide(Catalog.layer))
}
export class MutateCatalog extends Command.Service<MutateCatalog>()(
  "chad-ui/MutateCatalog",
  {
    args: { operation: Operation },
    success: Message,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const catalog = yield* Catalog
      return ({ operation }) =>
        catalog.mutate(operation).pipe(
          Effect.match({
            onSuccess: (snapshot) => Message.Saved({ snapshot }),
            onFailure: (error) => Message.FailedSave({ reason: error.reason }),
          }),
        )
    }),
  ).pipe(Layer.provide(Catalog.layer))
}
