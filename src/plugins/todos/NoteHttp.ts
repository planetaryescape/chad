import { Effect, Layer, Schema } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import * as Note from "./Note.ts"
import { Notes } from "./Notes.ts"

const Query = Schema.Struct({
  ...Note.List.fields,
  limit: Schema.NumberFromString.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 1, maximum: 100 }),
  ),
})
const headers = { "cache-control": "no-store" }
const status = {
  invalid_input: 400,
  not_found: 404,
  conflict: 409,
  invalid_transition: 409,
  capacity: 503,
  storage: 503,
  corrupt_store: 503,
}
const failure = (error: Note.NoteError) =>
  HttpServerResponse.jsonUnsafe(
    { error: { reason: error.reason } },
    { status: status[error.reason], headers },
  )
const invalidInput = () => new Note.NoteError({ reason: "invalid_input" })
const json = <A, R>(effect: Effect.Effect<A, Note.NoteError, R>) =>
  effect.pipe(
    Effect.flatMap((value) => HttpServerResponse.json(value, { headers })),
    Effect.catchTags({
      NoteError: (error) => Effect.succeed(failure(error)),
      HttpBodyError: () =>
        Effect.succeed(HttpServerResponse.empty({ status: 503, headers })),
    }),
  )
const body = <A, B>(
  schema: Schema.ConstraintDecoder<A>,
  run: (input: A) => Effect.Effect<B, Note.NoteError>,
) =>
  json(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const value = yield* request.json.pipe(Effect.mapError(invalidInput))
      const parsed = yield* Schema.decodeEffect(schema, {
        onExcessProperty: "error",
      })(value).pipe(Effect.mapError(invalidInput))
      return yield* run(parsed)
    }),
  )
const query = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest
  const url = yield* Effect.try({
    try: () => new URL(request.url, "http://localhost"),
    catch: invalidInput,
  })
  return HttpServerRequest.searchParamsFromURL(url)
})

export const routes = (notes: Notes["Service"]) =>
  Layer.mergeAll(
    HttpRouter.add(
      "GET",
      "/api/notes",
      json(
        Effect.gen(function* () {
          const params = yield* query
          const input = yield* Schema.decodeUnknownEffect(Query, {
            onExcessProperty: "error",
          })({ ...params, limit: params["limit"] ?? "100" }).pipe(
            Effect.mapError(invalidInput),
          )
          return yield* notes.list(input)
        }),
      ),
    ),
    HttpRouter.add(
      "GET",
      "/api/notes/get",
      json(
        Effect.gen(function* () {
          const input = yield* Schema.decodeUnknownEffect(Note.Get, {
            onExcessProperty: "error",
          })(yield* query).pipe(Effect.mapError(invalidInput))
          return yield* notes.get(input)
        }),
      ),
    ),
    HttpRouter.add(
      "POST",
      "/api/notes/capture",
      body(Note.Capture, notes.capture),
    ),
    HttpRouter.add("POST", "/api/notes/edit", body(Note.Edit, notes.edit)),
    HttpRouter.add(
      "POST",
      "/api/notes/archive",
      body(Note.Target, notes.archive),
    ),
    HttpRouter.add(
      "POST",
      "/api/notes/restore",
      body(Note.Target, notes.restore),
    ),
  )
