import { Context, Effect, Layer, Schema } from "effect"
import * as M from "./MetadataModel.ts"
import { WorkspaceStore } from "./WorkspaceStore.ts"

export class Metadata extends Context.Service<
  Metadata,
  {
    readonly get: (input: M.Target) => Effect.Effect<M.Entry, M.MetadataError>
    readonly list: (
      input: M.List,
    ) => Effect.Effect<typeof M.Page.Type, M.MetadataError>
    readonly setHandoff: (
      input: M.SetHandoff,
    ) => Effect.Effect<M.Entry, M.MetadataError>
  }
>()("chad/cloud/workspace/Metadata") {
  static readonly layer = Layer.effect(
    Metadata,
    Effect.gen(function* () {
      const store = yield* WorkspaceStore
      const parse = <A>(schema: Schema.ConstraintDecoder<A>, value: unknown) =>
        Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(
          value,
        ).pipe(
          Effect.mapError(
            () => new M.MetadataError({ reason: "invalid_input" }),
          ),
        )
      return Metadata.of({
        get: Effect.fn("Metadata.get")(function* (input) {
          return yield* store.metadataGet(yield* parse(M.Target, input))
        }),
        list: Effect.fn("Metadata.list")(function* (input) {
          return yield* store.metadataList(yield* parse(M.List, input))
        }),
        setHandoff: Effect.fn("Metadata.setHandoff")(function* (input) {
          return yield* store.metadataSetHandoff(
            yield* parse(M.SetHandoff, input),
          )
        }),
      })
    }),
  )
}
