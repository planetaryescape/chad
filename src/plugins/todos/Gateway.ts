import { Effect, Layer, Option, Redacted, Schema, Stream } from "effect"
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http"
import * as Activity from "../../Activity.ts"

export interface Options {
  readonly hostToken?: Redacted.Redacted<string> | undefined
  readonly sentryToken?: Redacted.Redacted<string> | undefined
}

const headers = {
  "cache-control": "private, no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
}
const failure = (reason: string, status = 503) =>
  HttpServerResponse.jsonUnsafe({ error: { reason } }, { status, headers })
const json = (value: Schema.Json) =>
  HttpServerResponse.jsonUnsafe(value, { headers })
const Limit = Schema.NumberFromString.check(
  Schema.isInt(),
  Schema.isBetween({ minimum: 1, maximum: 100 }),
)
const HostQuery = Schema.Record(Schema.String, Schema.Unknown).check(
  Schema.isMaxProperties(0),
)
const SentryQuery = Schema.Struct({
  after: Schema.optionalKey(
    Schema.String.check(Schema.isBetweenLength(1, 512), Schema.isTrimmed()),
  ),
  limit: Limit,
})
const ActivityQuery = Schema.Struct({
  limit: Limit,
  before: Schema.optionalKey(Schema.fromJsonString(Activity.Cursor)),
})
const maxBytes = 1024 * 1024

class UpstreamUnavailable extends Schema.TaggedError<UpstreamUnavailable>()(
  "TodosUpstreamUnavailable",
  {},
) {}

const queryOf = Effect.fnUntraced(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest
  const url = yield* Effect.try({
    try: () => new URL(request.url, "http://gateway.invalid"),
    catch: () => new UpstreamUnavailable(),
  })
  return HttpServerRequest.searchParamsFromURL(url)
})

export const routes = Effect.fnUntraced(function* (options: Options) {
  const client = yield* Effect.serviceOption(HttpClient.HttpClient)
  const activity = yield* Effect.serviceOption(Activity.Activity)
  const proxy = Effect.fnUntraced(
    function* (kind: "host" | "sentry") {
      const query = yield* queryOf()
      const params = new URLSearchParams()
      if (kind === "sentry") {
        const parsed = yield* Schema.decodeUnknownEffect(SentryQuery, {
          onExcessProperty: "error",
        })({ ...query, limit: query["limit"] ?? "100" })
        params.set("limit", String(parsed.limit))
        if (parsed.after !== undefined) params.set("after", parsed.after)
      } else {
        yield* Schema.decodeEffect(HostQuery)(query)
      }
      const token = kind === "host" ? options.hostToken : options.sentryToken
      if (token === undefined || Option.isNone(client)) {
        return failure("not_configured")
      }
      const url =
        kind === "host"
          ? "http://127.0.0.1:8790/api/host"
          : `http://127.0.0.1:8789/api/sentry?${params}`
      const http = HttpClient.withScope(client.value)
      const value = yield* Effect.scoped(
        Effect.gen(function* () {
          const request = HttpClientRequest.get(url).pipe(
            HttpClientRequest.bearerToken(token),
            HttpClientRequest.acceptJson,
          )
          const upstream = yield* http.execute(request)
          if (
            upstream.status !== 200 ||
            (upstream.url !== "" && upstream.url !== url) ||
            !/^application\/(?:[a-z0-9.+-]*\+)?json(?:;|$)/i.test(
              upstream.headers["content-type"] ?? "",
            )
          ) {
            return yield* new UpstreamUnavailable()
          }
          const length = upstream.headers["content-length"]
          if (length !== undefined && Number(length) > maxBytes) {
            return yield* new UpstreamUnavailable()
          }
          const buffer = new Uint8Array(maxBytes)
          let size = 0
          yield* Stream.runForEach(upstream.stream, (chunk) =>
            Effect.gen(function* () {
              if (size + chunk.byteLength > maxBytes) {
                return yield* new UpstreamUnavailable()
              }
              buffer.set(chunk, size)
              size += chunk.byteLength
            }),
          )
          return yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(
            new TextDecoder().decode(buffer.subarray(0, size)),
          )
        }),
      ).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, {
          redirect: "manual",
          credentials: "omit",
        }),
        Effect.timeout("5 seconds"),
        Effect.mapError(() => new UpstreamUnavailable()),
      )
      return json(value)
    },
    Effect.catchTags({
      SchemaError: () => Effect.succeed(failure("invalid_input", 400)),
      TodosUpstreamUnavailable: () =>
        Effect.succeed(failure("upstream_unavailable")),
    }),
  )
  const recent = Effect.gen(function* () {
    const query = yield* queryOf()
    const input = yield* Schema.decodeUnknownEffect(ActivityQuery, {
      onExcessProperty: "error",
    })({ ...query, limit: query["limit"] ?? "20" })
    if (Option.isNone(activity)) return failure("not_configured")
    const page = yield* activity.value.recent(input)
    const projected = yield* Schema.decodeEffect(Activity.Page)(page).pipe(
      Effect.mapError(
        () => new Activity.Unavailable({ reason: "invalid_metadata" }),
      ),
    )
    return HttpServerResponse.jsonUnsafe(projected, { headers })
  }).pipe(
    Effect.catchTags({
      SchemaError: () => Effect.succeed(failure("invalid_input", 400)),
      TodosUpstreamUnavailable: () =>
        Effect.succeed(failure("invalid_input", 400)),
      ActivityUnavailable: (error) =>
        Effect.succeed(
          failure(
            error.reason === "invalid_input" ? "invalid_input" : "unavailable",
            error.reason === "invalid_input" ? 400 : 503,
          ),
        ),
    }),
  )
  return Layer.mergeAll(
    HttpRouter.add("GET", "/api/host", proxy("host")),
    HttpRouter.add("GET", "/api/sentry", proxy("sentry")),
    HttpRouter.add("GET", "/api/activity", recent),
  )
})
