import { createHash, timingSafeEqual } from "node:crypto"
import { createServer } from "node:http"
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer"
import {
  ByteSize,
  Cause,
  Clock,
  Config,
  Effect,
  Fiber,
  Option,
  Redacted,
  Result,
  Schedule,
  Schema,
} from "effect"
import {
  HttpIncomingMessage,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http"
import { Admission, AdmissionUnavailable, List } from "./Admission.ts"
import {
  config,
  InvalidWebhook,
  makeWebhookParser,
  maxBodyBytes,
} from "./Webhook.ts"

export interface Options {
  readonly webhook: unknown
  readonly allowedHosts: ReadonlyArray<string>
  readonly allowedOrigins?: ReadonlyArray<string> | undefined
  readonly host?: "127.0.0.1" | "0.0.0.0" | undefined
  readonly port?: number | undefined
  readonly privateHostPublish?: boolean | undefined
  readonly apiToken?: Redacted.Redacted<string> | undefined
}

export class HttpUnavailable extends Schema.TaggedError<HttpUnavailable>()(
  "SentryHttpUnavailable",
  { reason: Schema.Literals(["invalid_configuration", "listen_failed"]) },
) {}

const Binding = Schema.Struct({
  host: Schema.Literals(["127.0.0.1", "0.0.0.0"]),
  port: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65535 })),
  privateHostPublish: Schema.Boolean,
  allowedHosts: Schema.Array(
    Schema.String.check(
      Schema.isMaxLength(255),
      Schema.isPattern(/^[a-zA-Z0-9.-]+(?::[0-9]{1,5})?$/),
    ),
  ).check(Schema.isBetweenLength(1, 32)),
  allowedOrigins: Schema.Array(
    Schema.String.check(
      Schema.isMaxLength(280),
      Schema.isPattern(/^https?:\/\/[a-zA-Z0-9.-]+(?::[0-9]{1,5})?$/),
    ),
  ).check(Schema.isMaxLength(32)),
}).check(
  Schema.makeFilter(
    (binding) => binding.host !== "0.0.0.0" || binding.privateHostPublish,
  ),
)

const ApiToken = Schema.Redacted(
  Schema.String.check(
    Schema.isPattern(/^[a-zA-Z0-9_-]{43,128}$/),
    Schema.makeFilter((token) => new Set(token).size >= 16),
  ),
  { disallowJsonEncode: true },
)
const Query = Schema.Struct({
  after: List.fields.after,
  limit: Schema.NumberFromString.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 1, maximum: 100 }),
  ),
})

const response = (status: number, value: unknown) =>
  HttpServerResponse.jsonUnsafe(value, {
    status,
    headers: {
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      ...(status === 503 ? { "retry-after": "1" } : {}),
    },
  })

const webhookFailure = (error: InvalidWebhook) => {
  switch (error.reason) {
    case "unauthorized":
      return response(401, { error: error.reason })
    case "forbidden":
      return response(403, { error: error.reason })
    case "body_too_large":
      return response(413, { error: error.reason })
    case "stale":
    case "unsupported":
    case "invalid_payload":
    case "invalid_clock":
      return response(400, { error: error.reason })
  }
}

export const start = Effect.fnUntraced(function* (options: Options) {
  const invalidConfiguration = () =>
    new HttpUnavailable({ reason: "invalid_configuration" })
  const binding = yield* Schema.decodeEffect(Binding)({
    host: options.host ?? "127.0.0.1",
    port: options.port ?? 8789,
    privateHostPublish: options.privateHostPublish ?? false,
    allowedHosts: options.allowedHosts,
    allowedOrigins: options.allowedOrigins ?? [],
  }).pipe(Effect.mapError(invalidConfiguration))
  const parse = yield* makeWebhookParser(options.webhook)
  let expected: Buffer | undefined
  if (options.apiToken !== undefined) {
    const token = yield* Schema.decodeEffect(ApiToken)(options.apiToken).pipe(
      Effect.mapError(invalidConfiguration),
    )
    expected = createHash("sha256")
      .update(`Bearer ${Redacted.value(token)}`)
      .digest()
  }
  const allowedHosts = new Set(
    binding.allowedHosts.map((host) => host.toLowerCase()),
  )
  const allowedOrigins = new Set(binding.allowedOrigins)
  const admission = yield* Admission
  const scope = yield* Effect.scope
  const app = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const url = yield* Effect.try({
      try: () => new URL(request.url, "http://sentry.invalid"),
      catch: () => new InvalidWebhook({ reason: "invalid_payload" }),
    })
    if (url.pathname === "/api/sentry" && expected !== undefined) {
      if (request.method !== "GET") {
        return response(405, { error: "method_not_allowed" })
      }
      const supplied = createHash("sha256")
        .update(request.headers["authorization"] ?? "")
        .digest()
      if (!timingSafeEqual(expected, supplied)) {
        return response(401, { error: "unauthorized" })
      }
      const query = HttpServerRequest.searchParamsFromURL(url)
      const input = yield* Schema.decodeUnknownEffect(Query, {
        onExcessProperty: "error",
      })({ ...query, limit: query["limit"] ?? "100" }).pipe(
        Effect.mapError(
          () => new AdmissionUnavailable({ reason: "invalid_input" }),
        ),
      )
      return response(200, yield* admission.list(input))
    }
    if (url.pathname !== "/alerts/sentry") {
      return response(404, { error: "not_found" })
    }
    if (request.method !== "POST") {
      return response(405, { error: "method_not_allowed" })
    }
    const length = request.headers["content-length"]
    if (length !== undefined && Number(length) > maxBodyBytes) {
      return response(413, { error: "body_too_large" })
    }
    const buffered = yield* Effect.result(request.arrayBuffer)
    if (Result.isFailure(buffered)) {
      const reason = buffered.failure.reason
      return response(
        reason._tag === "RequestParseError" && reason.reason === "BodyTooLarge"
          ? 413
          : 400,
        { error: "invalid_body" },
      )
    }
    const { alert, title } = yield* parse(
      {
        body: new Uint8Array(buffered.success),
        headers: request.headers,
      },
      yield* Clock.currentTimeMillis,
    )
    const saving = yield* admission
      .admit(alert, title)
      .pipe(Effect.forkIn(scope))
    const outcome = yield* Fiber.join(saving).pipe(
      Effect.timeoutOption("200 millis"),
    )
    if (Option.isSome(outcome)) {
      return response(202, { admission: outcome.value.status })
    }
    // Sentry drops the request after about a second and may not send it again, so a slow save outlives the reply.
    yield* Fiber.join(saving).pipe(
      Effect.catchTag("SentryAdmissionUnavailable", () =>
        admission.admit(alert, title).pipe(
          Effect.retry({
            times: 6,
            schedule: Schedule.exponential("500 millis"),
            while: (error) =>
              error._tag === "SentryAdmissionUnavailable" &&
              error.reason === "storage_failure",
          }),
        ),
      ),
      Effect.catch((error) =>
        Effect.logWarning("A Sentry alert was not saved").pipe(
          Effect.annotateLogs({
            event: "sentry.save-failed",
            issue: alert.issueId,
            reason: "reason" in error ? error.reason : error._tag,
          }),
        ),
      ),
      Effect.forkIn(scope),
    )
    return response(202, { admission: "pending" })
  }).pipe(
    Effect.provideService(
      HttpIncomingMessage.MaxBodySize,
      ByteSize.bytes(maxBodyBytes),
    ),
    Effect.catchTags({
      SentryInvalidWebhook: (error) => Effect.succeed(webhookFailure(error)),
      SentryDeliveryConflict: () =>
        Effect.succeed(response(409, { error: "delivery_conflict" })),
      SentryAdmissionUnavailable: (error) =>
        Effect.succeed(
          response(error.reason === "invalid_input" ? 400 : 503, {
            error:
              error.reason === "invalid_input"
                ? "invalid_input"
                : "storage_unavailable",
          }),
        ),
    }),
  )
  const guarded = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const host = request.headers["host"]
    const origin = request.headers["origin"]
    if (
      host === undefined ||
      !allowedHosts.has(host.toLowerCase()) ||
      (origin !== undefined && !allowedOrigins.has(origin))
    ) {
      return response(403, { error: "forbidden" })
    }
    const result = yield* app
    return origin === undefined
      ? result
      : HttpServerResponse.setHeaders(result, {
          "access-control-allow-origin": origin,
          vary: "Origin",
        })
  }).pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterrupts(cause),
      () => Effect.succeed(response(503, { error: "service_unavailable" })),
    ),
    Effect.interruptible,
  )
  const http = yield* NodeHttpServer.make(
    () => createServer({ requestTimeout: 30_000, headersTimeout: 15_000 }),
    { host: binding.host, port: binding.port },
  ).pipe(
    Effect.mapError(() => new HttpUnavailable({ reason: "listen_failed" })),
  )
  yield* http.serve(guarded)
  return http.address
})

export const server = Effect.scoped(
  Effect.gen(function* () {
    const invalidConfiguration = () =>
      new HttpUnavailable({ reason: "invalid_configuration" })
    const enabled = yield* Config.Boolean("enabled").pipe(
      Config.withDefault(false),
      Config.nested("http"),
      Effect.mapError(invalidConfiguration),
    )
    if (!enabled) return
    const options = yield* Config.all({
      host: Config.Literals(["127.0.0.1", "0.0.0.0"], "host").pipe(
        Config.withDefault("127.0.0.1"),
      ),
      port: Config.Int("port").pipe(Config.withDefault(8789)),
      privateHostPublish: Config.Boolean("privateHostPublish").pipe(
        Config.withDefault(false),
      ),
      allowedHosts: Config.Array(Schema.String, "allowedHosts"),
      allowedOrigins: Config.Array(Schema.String, "allowedOrigins").pipe(
        Config.withDefault([]),
      ),
      apiToken: Config.option(Config.Redacted("apiToken")),
    }).pipe(Config.nested("http"), Effect.mapError(invalidConfiguration))
    const webhook = yield* config.pipe(Effect.mapError(invalidConfiguration))
    yield* start({
      ...options,
      webhook,
      apiToken: Option.getOrUndefined(options.apiToken),
    })
    return yield* Effect.never
  }),
)
