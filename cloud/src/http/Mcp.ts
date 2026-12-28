import { Effect, Layer, Option, Schema } from "effect"
import { McpProtocol, McpServer, type Tool } from "effect/ai"
import { HttpEffect, HttpRouter } from "effect/http"
import { AuthenticationError } from "../auth/Authentication.ts"
import { authenticateClient } from "../auth/ClientAccess.ts"
import type { ClientPrincipal } from "../auth/ClientCredentials.ts"
import { Admin } from "../admin/Service.ts"
import { Connections } from "../connections/Connections.ts"
import { CronStore } from "../cron/Store.ts"
import { PoolClients } from "../entities/PoolClients.ts"
import { Machines, Sessions } from "../execution/Services.ts"
import { MachineId } from "../execution/Protocol.ts"
import { Catalog } from "../workspace/Catalog.ts"
import { Metadata } from "../workspace/Metadata.ts"
import { Notes } from "../workspace/Notes.ts"
import { Todos } from "../workspace/Todos.ts"
import { jsonInput } from "./Input.ts"
import {
  McpAccess,
  canDiscoverTool,
  callerOf,
  makeMcpAccess,
  type McpAccessService,
  type McpCaller,
} from "./McpAccess.ts"
import { operationsHandlers, operationsTools } from "./McpOperations.ts"
import { authorizeWorkspace, errorResponse, type Options } from "./Routes.ts"
import * as Features from "./McpWorkspaceFeatures.ts"
import * as Workspace from "./McpWorkspace.ts"

const registeredTools: ReadonlyMap<string, Tool.Any> = new Map(
  [
    ...Object.values(Workspace.tools.tools),
    ...Object.values(Features.tools.tools),
    ...Object.values(operationsTools.tools),
  ].map((tool) => [tool.name, tool]),
)

const canSeeTool = (target: string, caller: McpCaller): boolean => {
  const tool = registeredTools.get(target)
  return tool !== undefined && canDiscoverTool(caller, tool)
}

interface AuthorizedMcp {
  readonly caller: McpCaller
  readonly principal: ClientPrincipal | undefined
}

const authorizeMcp = Effect.fnUntraced(function* (
  request: Request,
  options: Options,
) {
  const client = yield* authenticateClient(request)
  if (client !== undefined) {
    return {
      caller: callerOf(client),
      principal: client,
    } satisfies AuthorizedMcp
  }
  const legacy = yield* authorizeWorkspace(request, options)
  if (legacy._tag === "Dashboard") {
    return yield* new AuthenticationError({ reason: "forbidden" })
  }
  if (legacy._tag === "Owner") {
    return {
      caller: { _tag: "Owner" },
      principal: undefined,
    } satisfies AuthorizedMcp
  }
  if (legacy._tag === "Machine") {
    const machineId = yield* Schema.decodeUnknownEffect(MachineId)(
      legacy.machineId,
    ).pipe(
      Effect.mapError(() => new AuthenticationError({ reason: "forbidden" })),
    )
    return {
      caller: { _tag: "Machine", machineId },
      principal: undefined,
    } satisfies AuthorizedMcp
  }
  return yield* new AuthenticationError({ reason: "forbidden" })
})

const makeAccess = (authorized: AuthorizedMcp): McpAccessService =>
  makeMcpAccess(authorized.caller, authorized.principal)

const makeRegistrations = Effect.fnUntraced(function* (
  access: McpAccessService,
) {
  const visibility = McpServer.visibility(({ target }) =>
    Effect.succeed(canSeeTool(target, access.caller)),
  )
  const provideAccess = <A, E, R>(handlers: Layer.Layer<A, E, R>) =>
    handlers.pipe(Layer.provide(Layer.succeed(McpAccess, access)))
  const workspace = McpServer.toolkit(Workspace.tools).pipe(
    Layer.provide(visibility.layer),
    Layer.provide(provideAccess(Workspace.handlers)),
  )
  const features = McpServer.toolkit(Features.tools).pipe(
    Layer.provide(visibility.layer),
    Layer.provide(provideAccess(Features.handlers)),
  )
  const sessions = yield* Effect.serviceOption(Sessions)
  const machines = yield* Effect.serviceOption(Machines)
  const cron = yield* Effect.serviceOption(CronStore)
  const connections = yield* Effect.serviceOption(Connections)
  const admin = yield* Effect.serviceOption(Admin)
  const pool = yield* Effect.serviceOption(PoolClients)
  if (
    Option.isNone(sessions) ||
    Option.isNone(machines) ||
    Option.isNone(cron) ||
    Option.isNone(connections) ||
    Option.isNone(admin) ||
    Option.isNone(pool)
  ) {
    return Layer.mergeAll(workspace, features)
  }
  const operationsServices = Layer.mergeAll(
    Layer.succeed(Sessions, sessions.value),
    Layer.succeed(Machines, machines.value),
    Layer.succeed(CronStore, cron.value),
    Layer.succeed(Connections, connections.value),
    Layer.succeed(Admin, admin.value),
    Layer.succeed(PoolClients, pool.value),
  )
  const operations = McpServer.toolkit(operationsTools).pipe(
    Layer.provide(visibility.layer),
    Layer.provide(
      operationsHandlers.pipe(
        Layer.provide(
          Layer.merge(operationsServices, Layer.succeed(McpAccess, access)),
        ),
      ),
    ),
  )
  return Layer.mergeAll(workspace, features, operations)
})

const layer = <R>(
  options: Options,
  registrations: Layer.Layer<never, never, R>,
) =>
  McpServer.layerHttpRequestScoped({
    name: "chad",
    version: "0.0.0",
    path: "/mcp",
    protocols: [McpProtocol.v2026_07_28],
    allowedOrigins: options.allowedOrigins,
    registrations,
  })

export const handle = Effect.fnUntraced(
  function* (request: Request, options: Options) {
    const authorized = yield* authorizeMcp(request, options)
    const access = makeAccess(authorized)
    let boundedRequest = request
    if (request.method === "POST") {
      const input = yield* jsonInput(request, Schema.Unknown)
      const headers = new Headers(request.headers)
      headers.delete("content-length")
      boundedRequest = new Request(request.url, {
        method: request.method,
        headers,
        body: JSON.stringify(input),
        signal: request.signal,
      })
    }
    const context = yield* Effect.context<Todos | Notes | Catalog | Metadata>()
    const app = Effect.gen(function* () {
      const registrations = yield* makeRegistrations(access)
      return yield* yield* HttpRouter.toHttpEffect(
        layer(options, registrations),
      )
    }).pipe(Effect.interruptible)
    const bridge = HttpEffect.toWebHandlerWith<
      Todos | Notes | Catalog | Metadata,
      Effect.Services<typeof app>
    >(context)(app)
    const webResponse = yield* Effect.promise((signal) =>
      bridge(
        new Request(boundedRequest, {
          signal: AbortSignal.any([request.signal, signal]),
        }),
      ),
    )
    webResponse.headers.set("cache-control", "no-store")
    webResponse.headers.set("x-content-type-options", "nosniff")
    return webResponse
  },
  Effect.catch((error) => Effect.succeed(errorResponse(error))),
)
