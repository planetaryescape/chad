import { createHash, timingSafeEqual } from "node:crypto"
import { createServer } from "node:http"
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer"
import {
  ByteSize,
  Config,
  Context,
  Effect,
  Layer,
  Redacted,
  Result,
  Schema,
} from "effect"
import {
  HttpIncomingMessage,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http"
import { HostResources } from "./resources.ts"

export interface Options {
  readonly token: Redacted.Redacted<string>
  readonly allowedHosts: ReadonlyArray<string>
  readonly allowedOrigins: ReadonlyArray<string>
  readonly host?: "127.0.0.1" | "::1" | "0.0.0.0" | undefined
  readonly port?: number | undefined
}

export class InvalidConfiguration extends Schema.TaggedError<InvalidConfiguration>()(
  "HostHttpInvalidConfiguration",
  {},
) {}

const Binding = Schema.Struct({
  host: Schema.Literals(["127.0.0.1", "::1", "0.0.0.0"]),
  port: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65535 })),
  allowedHosts: Schema.Array(
    Schema.String.check(
      Schema.isPattern(
        /^(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:]+\])(?::[0-9]{1,5})?$/,
      ),
    ),
  ).check(Schema.isBetweenLength(1, 32)),
  allowedOrigins: Schema.Array(
    Schema.String.check(
      Schema.isPattern(
        /^https?:\/\/(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:]+\])(?::[0-9]{1,5})?$/,
      ),
    ),
  ).check(Schema.isBetweenLength(1, 32)),
})
const Token = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43,128}$/))
const bodyLimit = 8 * 1024
const response = (status: number) =>
  HttpServerResponse.empty({
    status,
    headers: {
      "cache-control": "no-store",
      ...(status === 405 ? { allow: "GET" } : {}),
    },
  })
const json = (value: unknown) =>
  HttpServerResponse.json(value, {
    headers: { "cache-control": "no-store" },
  }).pipe(Effect.orElseSucceed(() => response(503)))

export const start = Effect.fnUntraced(function* (options: Options) {
  const binding = yield* Schema.decodeEffect(Binding)({
    host: options.host ?? "127.0.0.1",
    port: options.port ?? 8790,
    allowedHosts: options.allowedHosts,
    allowedOrigins: options.allowedOrigins,
  }).pipe(Effect.mapError(() => new InvalidConfiguration()))
  const token = Redacted.value(options.token)
  if (!Schema.is(Token)(token) || new Set(token).size < 16) {
    return yield* new InvalidConfiguration()
  }
  const expected = createHash("sha256").update(`Bearer ${token}`).digest()
  const allowedHosts = new Set(
    binding.allowedHosts.map((host) => host.toLowerCase()),
  )
  const allowedOrigins = new Set(binding.allowedOrigins)
  const resources = yield* HostResources
  const app = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const supplied = createHash("sha256")
      .update(request.headers["authorization"] ?? "")
      .digest()
    if (!timingSafeEqual(expected, supplied)) return response(401)
    const host = request.headers["host"]
    const origin = request.headers["origin"]
    if (
      host === undefined ||
      !allowedHosts.has(host.toLowerCase()) ||
      (origin !== undefined && !allowedOrigins.has(origin))
    ) {
      return response(403)
    }
    if (request.method !== "GET") return response(405)
    const length = request.headers["content-length"]
    if (length !== undefined && Number(length) > bodyLimit) return response(413)
    const buffered = yield* Effect.result(request.arrayBuffer)
    if (Result.isFailure(buffered)) {
      return response(
        buffered.failure.reason._tag === "RequestParseError" &&
          buffered.failure.reason.reason === "BodyTooLarge"
          ? 413
          : 400,
      )
    }
    if (buffered.success.byteLength > bodyLimit) return response(413)
    const url = yield* Effect.try({
      try: () => new URL(request.url, "http://localhost"),
      catch: () => "invalid_url",
    }).pipe(Effect.result)
    if (Result.isFailure(url)) return response(400)
    if (url.success.pathname === "/health") return yield* json({ ok: true })
    if (url.success.pathname !== "/api/host") return response(404)
    yield* resources.sample
    return yield* resources.status.pipe(Effect.flatMap(json))
  }).pipe(
    Effect.provideService(
      HttpIncomingMessage.MaxBodySize,
      ByteSize.bytes(bodyLimit),
    ),
  )
  const context = yield* Layer.build(
    NodeHttpServer.layerServer(
      () => createServer({ requestTimeout: 30_000, headersTimeout: 15_000 }),
      { host: binding.host, port: binding.port },
    ),
  )
  const http = Context.get(context, HttpServer.HttpServer)
  yield* http.serve(app)
  return http.address
})

export const server = Effect.scoped(
  Effect.gen(function* () {
    const enabled = yield* Config.Boolean("enabled").pipe(
      Config.withDefault(false),
      Config.nested("http"),
      Effect.mapError(() => new InvalidConfiguration()),
    )
    if (!enabled) return
    const options = yield* Config.all({
      token: Config.Redacted("token"),
      host: Config.Literals(["127.0.0.1", "::1", "0.0.0.0"], "host").pipe(
        Config.withDefault("127.0.0.1"),
      ),
      port: Config.Int("port").pipe(Config.withDefault(8790)),
      allowedHosts: Config.Array(Schema.String, "allowedHosts"),
      allowedOrigins: Config.Array(Schema.String, "allowedOrigins"),
    }).pipe(
      Config.nested("http"),
      Effect.mapError(() => new InvalidConfiguration()),
    )
    yield* start(options)
    return yield* Effect.never
  }),
)
