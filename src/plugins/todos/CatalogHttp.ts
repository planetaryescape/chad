import { Effect, Layer, Schema } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { Catalog } from "./Catalog.ts"
import * as C from "./CatalogModel.ts"

const headers = { "cache-control": "no-store" }
const statuses = {
  invalid_input: 400,
  not_found: 404,
  conflict: 409,
  invalid_transition: 409,
  dependency_cycle: 409,
  capacity: 503,
  storage: 503,
  corrupt_store: 503,
}
const invalidInput = () => new C.CatalogError({ reason: "invalid_input" })
const json = <A, R>(effect: Effect.Effect<A, C.CatalogError, R>) =>
  effect.pipe(
    Effect.flatMap((value) => HttpServerResponse.json(value, { headers })),
    Effect.catchTags({
      CatalogError: (error) =>
        Effect.succeed(
          HttpServerResponse.jsonUnsafe(
            { error: { reason: error.reason } },
            { status: statuses[error.reason], headers },
          ),
        ),
      HttpBodyError: () =>
        Effect.succeed(HttpServerResponse.empty({ status: 503, headers })),
    }),
  )
const post = <A, B>(
  path: string,
  schema: Schema.ConstraintDecoder<A>,
  run: (input: A) => Effect.Effect<B, C.CatalogError>,
) =>
  HttpRouter.add(
    "POST",
    `/api/catalog/${path}`,
    json(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const value = yield* request.json.pipe(Effect.mapError(invalidInput))
        const parsed = yield* Schema.decodeEffect(schema, {
          onExcessProperty: "error",
        })(value).pipe(Effect.mapError(invalidInput))
        return yield* run(parsed)
      }),
    ),
  )
export const routes = (catalog: Catalog["Service"]) =>
  Layer.mergeAll(
    HttpRouter.add(
      "GET",
      "/api/catalog",
      json(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest
          const url = yield* Effect.try({
            try: () => new URL(request.url, "http://localhost"),
            catch: invalidInput,
          })
          const parsed = yield* Schema.decodeUnknownEffect(C.Get, {
            onExcessProperty: "error",
          })(HttpServerRequest.searchParamsFromURL(url)).pipe(
            Effect.mapError(invalidInput),
          )
          return yield* catalog.get(parsed)
        }),
      ),
    ),
    post("query", C.Query, catalog.query),
    post("neighborhood", C.NeighborhoodInput, catalog.neighborhood),
    post("project-create", C.CreateProject, catalog.createProject),
    post("project-edit", C.CreateProject, catalog.editProject),
    post("project-archive", C.ProjectTarget, catalog.archiveProject),
    post("project-restore", C.ProjectTarget, catalog.restoreProject),
    post("tag-create", C.CreateTag, catalog.createTag),
    post("tag-rename", C.CreateTag, catalog.renameTag),
    post("project-attach", C.ProjectAssociation, catalog.attachProject),
    post("project-detach", C.ProjectAssociation, catalog.detachProject),
    post("tag-attach", C.TagAssociation, catalog.attachTag),
    post("tag-detach", C.TagAssociation, catalog.detachTag),
    post(
      "relationship-attach",
      C.RelationshipAssociation,
      catalog.attachRelationship,
    ),
    post(
      "relationship-detach",
      C.RelationshipAssociation,
      catalog.detachRelationship,
    ),
    post("legacy-map", C.LegacyAssociation, catalog.mapLegacyProject),
    post("legacy-unmap", C.LegacyAssociation, catalog.unmapLegacyProject),
  )
