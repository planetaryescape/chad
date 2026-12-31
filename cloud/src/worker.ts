import { Effect, Layer, Redacted } from "effect"
import { FetchHttpClient, HttpEffect, HttpServerResponse } from "effect/http"
import { AccessTokensLive } from "./auth/Access.ts"
import { Authentication, AuthenticationError } from "./auth/Authentication.ts"
import { ClientAuthentication } from "./auth/ClientCredentials.ts"
import {
  ClientCredentialStoreLive,
  ClientCredentialsLive,
} from "./auth/ClientCredentialsD1.ts"
import { parseConfiguration } from "./auth/Configuration.ts"
import { CredentialCryptoLive } from "./auth/Crypto.ts"
import { MachineCredentialsLive } from "./auth/Machines.ts"
import { WorkerPairing } from "./auth/WorkerPairing.ts"
import { makeWorkerPairHandler } from "./auth/WorkerPairHttp.ts"
import { makeWorkspaceConnectHandler } from "./auth/WorkspaceConnectHttp.ts"
import * as Admin from "./admin/Service.ts"
import { makeAdminHandler } from "./admin/Http.ts"
import * as Connections from "./connections/Connections.ts"
import * as Commands from "./connections/Commands.ts"
import { makeCommandsHandler } from "./connections/CommandsHttp.ts"
import * as MentionPolicy from "./connections/MentionPolicy.ts"
import { makeMentionPolicyHandler } from "./connections/MentionPolicyHttp.ts"
import { MachineContext } from "./connections/MachineContext.ts"
import { makeMachineContextHandler } from "./connections/MachineContextHttp.ts"
import { makeConnectionsHandler } from "./connections/Http.ts"
import { makePluginTurnsHandler } from "./connections/PluginHttp.ts"
import * as PluginTurns from "./connections/PluginTurns.ts"
import { makeHandler as makeTimerHandler } from "./entities/Http.ts"
import * as PoolClients from "./entities/PoolClients.ts"
import {
  layer as timerAuthorityLayer,
  targetImportLayer,
} from "./entities/TimerAuthorityD1.ts"
import { layer as timerImportLayer } from "./entities/TimerImportD1.ts"
import { layer as cronThreadAssignment } from "./entities/CronThreadAssignmentD1.ts"
import { layer as cronStore } from "./cron/Store.ts"
import { makeCronHandler } from "./cron/Http.ts"
import { layerD1 } from "./execution/D1.ts"
import { D1ExecutionStore } from "./execution/D1Store.ts"
import { taskStateLayer } from "./execution/TaskState.ts"
import { makeTaskStateHandler } from "./execution/TaskStateHttp.ts"
import { executionRuntimeLive } from "./execution/Runtime.ts"
import {
  authorizeWorkspace,
  errorResponse,
  makeHandler,
} from "./http/Routes.ts"
import { serveAssets } from "./http/Assets.ts"
import { gateLayer, guardApplication } from "./import/Gate.ts"
import { makeImportHandler } from "./import/Http.ts"
import { nativeTargets } from "./import/NativeTargets.ts"
import { timerTargetsLayer } from "./import/TimerTargets.ts"
import { noticeTargets } from "./import/ImportNotices.ts"
import { workspaceTargets } from "./import/WorkspaceTargets.ts"
import { executionTargets } from "./import/ExecutionTargets.ts"
import { preparedTargets } from "./import/Prepared.ts"
import { makePreparedImportHandler } from "./import/PreparedHttp.ts"
import * as Persistence from "./persistence/Live.ts"
import { ChatMediaStorage } from "./persistence/ChatMediaStorage.ts"
import * as Activity from "./projections/Activity.ts"
import { HostProjection } from "./projections/Host.ts"
import { makeProjectionHandler } from "./projections/Http.ts"
import { MemoryProjection } from "./projections/Memory.ts"
import { makeMemoryHandler } from "./projections/MemoryHttp.ts"
import { SentryProjection } from "./projections/Sentry.ts"
import { D1Binding } from "./storage/D1.ts"
import * as Workspace from "./workspace/Live.ts"
import { PullRequests } from "./github/GitHub.ts"
import { GitHubTransport } from "./github/Transport.ts"
import { makePullRequestHandler } from "./github/Http.ts"
import { GitHubReadCache } from "./github/ReadCache.ts"
import { GitHubCacheStore } from "./github/ReadCacheStore.ts"
import { layer as cloudflareTracing } from "@alchemy.run/cloudflare/Workers/CloudflareTracer"
import { makeApprovalHandler } from "./recordings/Approval.ts"
import { recordingFailure } from "./recordings/PairHttp.ts"

export interface WorkerEnv {
  readonly DB: D1Database
  readonly CHAT_MEDIA_BUCKET?: R2Bucket
  readonly OWNER_API_TOKEN: string
  readonly DASHBOARD_ORIGIN: string
  readonly ASSETS?: Fetcher
  readonly CLUSTER_POOL: Pick<Fetcher, "fetch">
  readonly CLUSTER_GATEWAY_TOKEN: string
  readonly CF_ACCESS_ISSUER?: string
  readonly CF_ACCESS_AUDIENCE?: string
  readonly CF_ACCESS_OWNER_SUBJECT?: string
  readonly GITHUB_PULL_REQUESTS_TOKEN?: string
  readonly RECORDINGS_SERVICE?: Pick<Fetcher, "fetch">
}

const unavailable = () =>
  Response.json(
    { error: { reason: "unavailable" } },
    {
      status: 503,
      headers: {
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    },
  )

const handle = Effect.fn("CloudWorker.fetch")(function* (
  request: Request,
  env: WorkerEnv,
) {
  if (
    env.CLUSTER_POOL === undefined ||
    env.CLUSTER_GATEWAY_TOKEN === undefined ||
    env.CLUSTER_GATEWAY_TOKEN.length === 0
  ) {
    return yield* new AuthenticationError({
      reason: "invalid_configuration",
    })
  }
  const configuration = yield* parseConfiguration({
    ownerToken: env.OWNER_API_TOKEN,
    dashboardOrigin: env.DASHBOARD_ORIGIN,
    ...(env.CF_ACCESS_ISSUER === undefined || env.CF_ACCESS_ISSUER === ""
      ? {}
      : { accessIssuer: env.CF_ACCESS_ISSUER }),
    ...(env.CF_ACCESS_AUDIENCE === undefined || env.CF_ACCESS_AUDIENCE === ""
      ? {}
      : { accessAudience: env.CF_ACCESS_AUDIENCE }),
    ...(env.CF_ACCESS_OWNER_SUBJECT === undefined ||
    env.CF_ACCESS_OWNER_SUBJECT === ""
      ? {}
      : { accessOwnerSubject: env.CF_ACCESS_OWNER_SUBJECT }),
  })
  const database = Layer.succeed(D1Binding, env.DB)
  const github = PullRequests.layer.pipe(
    Layer.provide(
      GitHubReadCache.layer.pipe(
        Layer.provide(
          GitHubCacheStore.cloudflare(caches, new URL(request.url).origin),
        ),
      ),
    ),
    Layer.provide(
      GitHubTransport.layer(
        env.GITHUB_PULL_REQUESTS_TOKEN === undefined
          ? undefined
          : Redacted.make(env.GITHUB_PULL_REQUESTS_TOKEN),
      ),
    ),
    Layer.provide(Layer.fresh(FetchHttpClient.layer)),
  )
  const records = layerD1.pipe(
    Layer.provide(Layer.merge(database, executionRuntimeLive)),
  )
  const pool = PoolClients.layer(
    env.CLUSTER_POOL,
    Redacted.make(env.CLUSTER_GATEWAY_TOKEN),
  )
  const execution = PoolClients.sessionsThroughPool.pipe(
    Layer.provideMerge(records),
    Layer.provide(pool),
  )
  const auth = Authentication.layer(configuration.authentication).pipe(
    Layer.provide(
      Layer.mergeAll(
        CredentialCryptoLive,
        AccessTokensLive(configuration.access),
        MachineCredentialsLive.pipe(Layer.provide(execution)),
      ),
    ),
  )
  const clientCredentials = ClientCredentialsLive.pipe(Layer.provide(database))
  const clientAuthentication = ClientAuthentication.layer.pipe(
    Layer.provide(Layer.merge(CredentialCryptoLive, clientCredentials)),
  )
  const clientCredentialStore = ClientCredentialStoreLive.pipe(
    Layer.provide(Layer.merge(database, CredentialCryptoLive)),
  )
  const persistence = Persistence.withChatMedia(
    ChatMediaStorage.r2(env.CHAT_MEDIA_BUCKET),
  ).pipe(Layer.provide(database))
  const workspace = Workspace.layer.pipe(Layer.provide(database))
  const gate = gateLayer.pipe(Layer.provide(Layer.merge(database, persistence)))
  const cron = cronStore.pipe(
    Layer.provide(
      Layer.merge(database, cronThreadAssignment.pipe(Layer.provide(database))),
    ),
  )
  const store = D1ExecutionStore.layer.pipe(
    Layer.provide(Layer.merge(database, executionRuntimeLive)),
  )
  const pluginTurns = PluginTurns.layer.pipe(
    Layer.provide(
      Layer.mergeAll(database, persistence, execution, executionRuntimeLive),
    ),
  )
  const timerImport = timerImportLayer.pipe(Layer.provide(database))
  const timerAuthority = timerAuthorityLayer.pipe(
    Layer.provide(
      Layer.mergeAll(database, store, persistence, pluginTurns, timerImport),
    ),
  )
  const timerTargetImport = targetImportLayer.pipe(
    Layer.provide(
      Layer.mergeAll(database, store, persistence, timerAuthority, timerImport),
    ),
  )
  const importedTimers = timerTargetsLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        database,
        store,
        pool,
        persistence,
        gate,
        cron,
        timerImport,
        timerTargetImport,
      ),
    ),
  )
  const importedExecution = executionTargets.pipe(
    Layer.provide(Layer.merge(database, gate)),
  )
  const imports = nativeTargets.pipe(
    Layer.provide(
      Layer.mergeAll(
        workspace,
        persistence,
        gate,
        importedExecution,
        importedTimers,
        workspaceTargets.pipe(Layer.provide(database)),
        noticeTargets.pipe(Layer.provide(database)),
      ),
    ),
  )
  const prepared = preparedTargets.pipe(
    Layer.provide(
      Layer.mergeAll(database, importedExecution, imports, persistence, gate),
    ),
  )
  const admission = PoolClients.admissionThroughPool.pipe(Layer.provide(pool))
  const commands = Commands.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        database,
        executionRuntimeLive,
        pluginTurns,
        PoolClients.continuationsThroughPool.pipe(Layer.provide(pool)),
      ),
    ),
  )
  const services = Layer.mergeAll(
    execution,
    database,
    auth,
    CredentialCryptoLive,
    clientCredentials,
    clientAuthentication,
    clientCredentialStore,
    WorkerPairing.layer.pipe(
      Layer.provide(Layer.merge(store, CredentialCryptoLive)),
    ),
    github,
    workspace,
    persistence,
    gate,
    imports,
    importedExecution,
    prepared,
    cron,
    pool,
    commands,
    MachineContext.layer.pipe(Layer.provide(database)),
    MentionPolicy.layer.pipe(Layer.provide(Layer.merge(store, commands))),
    taskStateLayer.pipe(Layer.provide(store)),
    Admin.layer.pipe(
      Layer.provide(Layer.mergeAll(database, persistence, pool)),
    ),
    timerAuthority,
    Activity.layer.pipe(Layer.provide(database)),
    SentryProjection.layer.pipe(
      Layer.provide(Layer.merge(database, persistence)),
    ),
    HostProjection.layer.pipe(
      Layer.provide(Layer.merge(database, persistence)),
    ),
    MemoryProjection.layer.pipe(
      Layer.provide(Layer.mergeAll(database, persistence, workspace)),
    ),
    Connections.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          database,
          persistence,
          execution,
          admission,
          executionRuntimeLive,
        ),
      ),
    ),
    pluginTurns,
  )
  const context = yield* Layer.build(services)
  return yield* Effect.gen(function* () {
    const preparedHandler = yield* makePreparedImportHandler({
      allowedOrigins: configuration.allowedOrigins,
    })
    const preparedImport = yield* preparedHandler(request)
    if (preparedImport !== undefined) return preparedImport
    const importHandler = yield* makeImportHandler({
      allowedOrigins: configuration.allowedOrigins,
    })
    const imported = yield* importHandler(request)
    if (imported !== undefined) return imported
    return yield* guardApplication(
      request,
      Effect.gen(function* () {
        const workerPairHandler = yield* makeWorkerPairHandler(
          configuration.allowedOrigins,
        )
        const workerPair = yield* workerPairHandler(request)
        if (workerPair !== undefined) return workerPair
        const workspaceConnectHandler = yield* makeWorkspaceConnectHandler(
          configuration.allowedOrigins,
        )
        const workspaceConnection = yield* workspaceConnectHandler(request)
        if (workspaceConnection !== undefined) return workspaceConnection
        const approvalHandler = yield* makeApprovalHandler({
          service: env.RECORDINGS_SERVICE,
          ownerToken: Redacted.make(env.OWNER_API_TOKEN),
          allowedOrigins: configuration.allowedOrigins,
        })
        const approval = yield* approvalHandler(request).pipe(
          Effect.catchTag("RecordingError", (error) =>
            Effect.succeed(recordingFailure(error)),
          ),
          Effect.catchTag("RecordingApprovalError", () =>
            Effect.succeed(
              Response.json(
                { error: { reason: "unavailable" } },
                {
                  status: 503,
                  headers: { "cache-control": "private, no-store" },
                },
              ),
            ),
          ),
          Effect.catchTag("AuthenticationError", (error) =>
            Effect.succeed(errorResponse(error)),
          ),
        )
        if (approval !== undefined) return approval
        const asset = yield* serveAssets(request, env.ASSETS).pipe(
          Effect.catchTag("AuthenticationError", (error) =>
            Effect.succeed(errorResponse(error)),
          ),
        )
        if (asset !== undefined) return asset
        if (
          new URL(request.url).pathname === "/api/pull-requests" ||
          new URL(request.url).pathname === "/api/pull-requests/detail"
        ) {
          const pullRequest = yield* Effect.flatMap(
            makePullRequestHandler,
            (handler) => handler(request),
          ).pipe(Effect.provide(Layer.fresh(cloudflareTracing)))
          if (pullRequest !== undefined) return pullRequest
        }
        const adminHandler = yield* makeAdminHandler({
          allowedOrigins: configuration.allowedOrigins,
        })
        const administration = yield* adminHandler(request)
        if (administration !== undefined) return administration
        const machineContextHandler = yield* makeMachineContextHandler
        const machineContext = yield* machineContextHandler(request)
        if (machineContext !== undefined) return machineContext
        const mentionHandler = yield* makeMentionPolicyHandler
        const mention = yield* mentionHandler(request)
        if (mention !== undefined) return mention
        const commandsHandler = yield* makeCommandsHandler
        const command = yield* commandsHandler(request)
        if (command !== undefined) return command
        const taskStateHandler = yield* makeTaskStateHandler
        const taskState = yield* taskStateHandler(request)
        if (taskState !== undefined) return taskState
        const options = {
          allowedOrigins: configuration.allowedOrigins,
        }
        const cronHandler = yield* makeCronHandler((incoming) =>
          authorizeWorkspace(incoming, options),
        )
        const cronRequest = yield* cronHandler(request)
        if (cronRequest !== undefined) return cronRequest
        const connections = yield* makeConnectionsHandler
        const connection = yield* connections(request)
        if (connection !== undefined) return connection
        const pluginTurns = yield* makePluginTurnsHandler
        const pluginTurn = yield* pluginTurns(request)
        if (pluginTurn !== undefined) return pluginTurn
        const projections = yield* makeProjectionHandler
        const projection = yield* projections(request)
        if (projection !== undefined) return projection
        const memoryHandler = yield* makeMemoryHandler({
          allowedOrigins: configuration.allowedOrigins,
        })
        const memory = yield* memoryHandler(request)
        if (memory !== undefined) return memory
        const timers = yield* makeTimerHandler((incoming) =>
          authorizeWorkspace(incoming, options),
        )
        const timer = yield* timers(request).pipe(
          Effect.catch((error) => Effect.succeed(errorResponse(error))),
        )
        if (timer !== undefined) return timer
        const handler = yield* makeHandler({
          allowedOrigins: configuration.allowedOrigins,
        })
        return yield* handler(request)
      }),
    )
  }).pipe(Effect.provideContext(context))
})

export default {
  fetch(request: Request, env: WorkerEnv): Promise<Response> {
    return HttpEffect.toWebHandler(
      handle(request, env).pipe(
        Effect.catchCause(() => Effect.succeed(unavailable())),
        Effect.map(HttpServerResponse.fromWeb),
        Effect.interruptible,
      ),
    )(request)
  },
}
