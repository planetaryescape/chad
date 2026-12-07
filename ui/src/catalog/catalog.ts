import {
  CatalogError,
  ErrorEnvelope,
  Neighborhood,
  Page,
  Snapshot,
  QueryInput,
  queryInput,
  type Entity,
  type Filters,
  type Operation,
} from "#domain/catalog"
import { Context, Effect, Layer, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"

const decode = <S extends Schema.Constraint>(
  response: HttpClientResponse.HttpClientResponse,
  schema: S,
) => {
  if (response.status >= 200 && response.status < 300)
    return HttpClientResponse.schemaBodyJson(schema)(response)
  return HttpClientResponse.schemaBodyJson(ErrorEnvelope)(response).pipe(
    Effect.flatMap(({ error }) =>
      Effect.fail(new CatalogError({ reason: error.reason })),
    ),
  )
}
const classify = (error: unknown) =>
  error instanceof CatalogError
    ? error
    : new CatalogError({ reason: "unknown" })

export class Catalog extends Context.Service<
  Catalog,
  {
    readonly get: () => Effect.Effect<Snapshot, CatalogError>
    readonly query: (
      filters: Filters,
      after: string | null,
    ) => Effect.Effect<typeof Page.Type, CatalogError>
    readonly neighborhood: (
      root: Entity,
    ) => Effect.Effect<typeof Neighborhood.Type, CatalogError>
    readonly mutate: (
      operation: Operation,
    ) => Effect.Effect<Snapshot, CatalogError>
  }
>()("chad-ui/Catalog") {
  static readonly layer = Layer.effect(
    Catalog,
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient
      const post = Effect.fn("Catalog.post")(
        function* <S extends Schema.Constraint>(
          path: string,
          body: unknown,
          schema: S,
        ) {
          const response = yield* client.execute(
            HttpClientRequest.post(`/api/catalog/${path}`).pipe(
              HttpClientRequest.setHeader("accept", "application/json"),
              HttpClientRequest.bodyJsonUnsafe(body),
            ),
          )
          return yield* decode(response, schema)
        },
        Effect.timeout("15 seconds"),
        Effect.mapError(classify),
      )
      return Catalog.of({
        get: Effect.fn("Catalog.get")(
          function* () {
            const response = yield* client.get("/api/catalog", {
              headers: { accept: "application/json" },
            })
            return yield* decode(response, Snapshot)
          },
          Effect.timeout("15 seconds"),
          Effect.mapError(classify),
        ),
        query: (filters, after) =>
          Schema.decodeUnknownEffect(QueryInput)(
            queryInput(filters, after),
          ).pipe(
            Effect.mapError(
              () => new CatalogError({ reason: "invalid_input" }),
            ),
            Effect.flatMap((input) => post("query", input, Page)),
          ),
        neighborhood: (root) =>
          post("neighborhood", { root, depth: 1, limit: 100 }, Neighborhood),
        mutate: ({ _tag, ...body }) => post(_tag, body, Snapshot),
      })
    }),
  )
}
