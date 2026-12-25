import { createHash, timingSafeEqual } from "node:crypto"
import { createServer } from "node:http"
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer"
import {
  ByteSize,
  Config,
  Context,
  Effect,
  Layer,
  Option,
  Redacted,
  Result,
  Schema,
} from "effect"
import { McpProtocol, McpServer, Toolkit } from "effect/ai"
import {
  HttpIncomingMessage,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http"
import * as Todos from "./Todos.ts"
import * as Dashboard from "./Dashboard.ts"
import * as Gateway from "./Gateway.ts"
import { handlers, tools } from "./Tools.ts"
import { Notes } from "./Notes.ts"
import * as NoteTools from "./NoteTools.ts"
import * as NoteHttp from "./NoteHttp.ts"
import { Catalog } from "./Catalog.ts"
import * as CatalogHttp from "./CatalogHttp.ts"
import * as CatalogTools from "./CatalogTools.ts"

export interface Options extends Gateway.Options {
  readonly token: Redacted.Redacted<string>
  readonly allowedHosts: ReadonlyArray<string>
  readonly allowedOrigins: ReadonlyArray<string>
  readonly host?: "127.0.0.1" | "::1" | "0.0.0.0" | undefined
  readonly port?: number | undefined
  readonly browserLogin?: Redacted.Redacted<string> | undefined
  readonly privateHostPublish?: boolean | undefined
  readonly dashboardDirectory?: string | undefined
}

export class InvalidConfiguration extends Schema.TaggedError<InvalidConfiguration>()(
  "TodosHttpInvalidConfiguration",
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
const HeaderValue = Schema.String.check(
  Schema.isBetweenLength(1, 4096),
  Schema.isPattern(/^[\x21-\x7e]+$/),
)
const Query = Schema.Struct({
  ...Todos.List.fields,
  limit: Schema.NumberFromString.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 1, maximum: 100 }),
  ),
})
const bodyLimit = 64 * 1024
const response = (status: number) =>
  HttpServerResponse.empty({
    status,
    headers: { "cache-control": "no-store" },
  })
const invalidInput = () => new Todos.TodoError({ reason: "invalid_input" })

const failure = (error: Todos.TodoError) => {
  let status: number
  switch (error.reason) {
    case "invalid_input":
      status = 400
      break
    case "not_found":
      status = 404
      break
    case "conflict":
    case "invalid_transition":
      status = 409
      break
    case "capacity":
    case "storage":
    case "corrupt_store":
      status = 503
      break
  }
  return HttpServerResponse.jsonUnsafe(
    { error: { reason: error.reason } },
    { status, headers: { "cache-control": "no-store" } },
  )
}

const json = (value: unknown) =>
  HttpServerResponse.json(value, {
    headers: { "cache-control": "no-store" },
  }).pipe(Effect.orElseSucceed(() => response(503)))

const body = Effect.fnUntraced(
  function* <A, B>(
    schema: Schema.ConstraintDecoder<A>,
    run: (input: A) => Effect.Effect<B, Todos.TodoError>,
  ) {
    const request = yield* HttpServerRequest.HttpServerRequest
    const value = yield* request.json.pipe(Effect.mapError(invalidInput))
    const input = yield* Schema.decodeEffect(schema, {
      onExcessProperty: "error",
    })(value).pipe(Effect.mapError(invalidInput))
    return yield* run(input)
  },
  Effect.flatMap(json),
  Effect.catchTag("TodoError", (error) => Effect.succeed(failure(error))),
)

const routes = (todos: Todos.Todos["Service"]) =>
  Layer.mergeAll(
    HttpRouter.add("GET", "/health", json({ ok: true })),
    HttpRouter.add(
      "GET",
      "/api/todos",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const url = yield* Effect.try({
          try: () => new URL(request.url, "http://localhost"),
          catch: invalidInput,
        })
        const query = HttpServerRequest.searchParamsFromURL(url)
        const input = yield* Schema.decodeUnknownEffect(Query, {
          onExcessProperty: "error",
        })({ ...query, limit: query["limit"] ?? "100" }).pipe(
          Effect.mapError(invalidInput),
        )
        return yield* todos.list(input)
      }).pipe(
        Effect.flatMap(json),
        Effect.catchTag("TodoError", (error) => Effect.succeed(failure(error))),
      ),
    ),
    HttpRouter.add(
      "POST",
      "/api/todos/capture",
      body(Todos.Capture, todos.capture),
    ),
    HttpRouter.add("POST", "/api/todos/edit", body(Todos.Edit, todos.edit)),
    HttpRouter.add(
      "POST",
      "/api/todos/set-status",
      body(Todos.SetStatus, todos.setStatus),
    ),
    HttpRouter.add(
      "POST",
      "/api/todos/complete",
      body(Todos.Target, todos.complete),
    ),
    HttpRouter.add(
      "POST",
      "/api/todos/cancel",
      body(Todos.Target, todos.cancel),
    ),
    HttpRouter.add(
      "POST",
      "/api/todos/triage",
      body(Todos.Triage, todos.triage),
    ),
  )

export const start = Effect.fnUntraced(function* (options: Options) {
  const binding = yield* Schema.decodeEffect(Binding)({
    host: options.host ?? "127.0.0.1",
    port: options.port ?? 8788,
    allowedHosts: options.allowedHosts,
    allowedOrigins: options.allowedOrigins,
  }).pipe(Effect.mapError(() => new InvalidConfiguration()))
  const token = Redacted.value(options.token)
  if (!Schema.is(Token)(token) || new Set(token).size < 16) {
    return yield* new InvalidConfiguration()
  }
  if (
    (options.browserLogin !== undefined &&
      (options.privateHostPublish !== true ||
        !Schema.is(HeaderValue)(Redacted.value(options.browserLogin)))) ||
    [options.hostToken, options.sentryToken].some(
      (value) =>
        value !== undefined && !Schema.is(HeaderValue)(Redacted.value(value)),
    )
  ) {
    return yield* new InvalidConfiguration()
  }
  const expected = createHash("sha256").update(`Bearer ${token}`).digest()
  const allowedHosts = new Set(
    binding.allowedHosts.map((host) => host.toLowerCase()),
  )
  const allowedOrigins = new Set(binding.allowedOrigins)
  const todos = yield* Todos.Todos
  const notes = yield* Notes
  const catalog = yield* Catalog
  const dashboard = yield* Dashboard.make(options.dashboardDirectory).pipe(
    Effect.mapError(() => new InvalidConfiguration()),
  )
  const gateway = yield* Gateway.routes(options)
  const app = yield* HttpRouter.toHttpEffect(
    Layer.mergeAll(
      routes(todos),
      NoteHttp.routes(notes),
      CatalogHttp.routes(catalog),
      gateway,
      McpServer.layerHttp({
        name: "chad-todos",
        version: "1.0.0",
        path: "/mcp",
        protocols: [McpProtocol.v2026_07_28, McpProtocol.v2025_11_25],
        allowedOrigins: binding.allowedOrigins,
        allowSessionTermination: true,
        allowSubscriptions: false,
        registrations: Layer.effectDiscard(
          McpServer.registerToolkit(
            Toolkit.merge(tools, NoteTools.tools, CatalogTools.tools),
          ),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(handlers, NoteTools.handlers, CatalogTools.handlers),
          ),
        ),
      }),
    ),
  )
  const guarded = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const supplied = createHash("sha256")
      .update(request.headers["authorization"] ?? "")
      .digest()
    const pathname = request.url.split("?")[0] ?? ""
    const bearer = timingSafeEqual(expected, supplied)
    const browserApi =
      pathname.startsWith("/api/") &&
      !/[%\\]/.test(pathname) &&
      !pathname.split("/").some((part) => part === "." || part === "..")
    const browser =
      options.browserLogin !== undefined &&
      request.headers["authorization"] === undefined &&
      request.headers["tailscale-user-login"] ===
        Redacted.value(options.browserLogin) &&
      (browserApi || Dashboard.isDashboardPath(pathname))
    if (!bearer && !browser) return response(401)
    const host = request.headers["host"]
    const origin = request.headers["origin"]
    if (
      host === undefined ||
      !allowedHosts.has(host.toLowerCase()) ||
      (origin !== undefined && !allowedOrigins.has(origin))
    ) {
      return response(403)
    }
    if (
      !bearer &&
      request.method !== "GET" &&
      request.method !== "HEAD" &&
      origin === undefined
    ) {
      return response(403)
    }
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
    if (
      (request.method === "GET" || request.method === "HEAD") &&
      Dashboard.isDashboardPath(pathname)
    ) {
      return yield* dashboard(pathname)
    }
    if (pathname === "/api/memory" || pathname.startsWith("/api/memory/")) {
      return HttpServerResponse.jsonUnsafe(
        { error: { reason: "not_configured" } },
        {
          status: 503,
          headers: {
            "cache-control": "private, no-store",
            "x-content-type-options": "nosniff",
            "referrer-policy": "no-referrer",
          },
        },
      )
    }
    return yield* app.pipe(
      Effect.catchTag("HttpServerError", (error) =>
        Effect.succeed(
          response(error.reason._tag === "RouteNotFound" ? 404 : 503),
        ),
      ),
    )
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
  yield* http.serve(guarded)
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
      port: Config.Int("port").pipe(Config.withDefault(8788)),
      allowedHosts: Config.Array(Schema.String, "allowedHosts"),
      allowedOrigins: Config.Array(Schema.String, "allowedOrigins"),
      browserLogin: Config.option(Config.Redacted("browserLogin")),
      privateHostPublish: Config.Boolean("privateHostPublish").pipe(
        Config.withDefault(false),
      ),
      dashboardDirectory: Config.option(Config.String("dashboardDirectory")),
      hostToken: Config.option(Config.Redacted("hostToken")),
      sentryToken: Config.option(Config.Redacted("sentryToken")),
    }).pipe(
      Config.nested("http"),
      Effect.mapError(() => new InvalidConfiguration()),
    )
    yield* start({
      ...options,
      browserLogin: Option.getOrUndefined(options.browserLogin),
      dashboardDirectory: Option.getOrUndefined(options.dashboardDirectory),
      hostToken: Option.getOrUndefined(options.hostToken),
      sentryToken: Option.getOrUndefined(options.sentryToken),
    })
    return yield* Effect.never
  }),
)
