import { ProjectionError } from "#domain/projection"
import { Effect, Option, Schema } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"

const NotConfigured = Schema.Struct({
  error: Schema.Union([
    Schema.Literal("not_configured"),
    Schema.Struct({ reason: Schema.Literal("not_configured") }),
  ]),
})

const failedResponse = Effect.fnUntraced(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  if (response.status === 401 || response.status === 403) {
    return yield* new ProjectionError({ reason: "unauthorized" })
  }
  const body = yield* response.json.pipe(
    Effect.catch(() => Effect.succeed(null)),
  )
  const configured = Schema.decodeUnknownOption(NotConfigured)(body)
  if (response.status === 503 && Option.isSome(configured)) {
    return yield* new ProjectionError({ reason: "not_configured" })
  }
  return yield* new ProjectionError({ reason: "unavailable" })
})

export const readProjection = <S extends Schema.Constraint>(
  client: HttpClient.HttpClient,
  path: string,
  schema: S,
) =>
  client.get(path, { headers: { accept: "application/json" } }).pipe(
    Effect.flatMap((response) =>
      response.status >= 200 && response.status < 300
        ? HttpClientResponse.schemaBodyJson(schema)(response).pipe(
            Effect.mapError(
              () => new ProjectionError({ reason: "invalid_response" }),
            ),
          )
        : failedResponse(response),
    ),
    Effect.timeout("15 seconds"),
    Effect.mapError((error) =>
      error instanceof ProjectionError
        ? error
        : new ProjectionError({ reason: "unavailable" }),
    ),
  )
