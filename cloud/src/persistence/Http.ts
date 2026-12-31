import { Effect, Schema } from "effect"
import { Authentication, AuthenticationError } from "../auth/Authentication.ts"
import {
  authenticateClientCredentials,
  requireCapability,
  type AccessPrincipal,
} from "../auth/ClientAccess.ts"
import { credentialsFromRequest } from "../auth/Http.ts"
import { InputError, jsonInput } from "../http/Input.ts"
import * as Connections from "./ConnectionStore.ts"
import * as Archives from "./ImportArchive.ts"
import * as M from "./Model.ts"
import * as Plugins from "./PluginStore.ts"
import * as Notices from "./Notices.ts"
import * as Chat from "./ChatOperations.ts"
import type { ExecutionRef } from "../execution/Protocol.ts"

type Failure = AuthenticationError | InputError | M.PersistenceError
type Route = (
  request: Request,
  principal: AccessPrincipal,
) => Effect.Effect<unknown, Failure>

const json = (
  value: unknown,
  status = 200,
  headers?: Readonly<Record<string, string>>,
) =>
  Response.json(value, {
    status,
    headers: { ...headers, "cache-control": "no-store" },
  })

const errorResponse = (error: Failure) => {
  switch (error.reason) {
    case "unauthenticated":
      return json({ error: error.reason }, 401)
    case "forbidden":
      return json({ error: error.reason }, 403)
    case "not_found":
      return json({ error: error.reason }, 404)
    case "conflict":
      return json({ error: error.reason }, 409)
    case "invalid_input":
      return json({ error: error.reason }, 400)
    case "body_too_large":
      return json({ error: error.reason }, 413)
    case "unsupported_media_type":
      return json({ error: error.reason }, 415)
    default:
      return json({ error: "unavailable" }, 503)
  }
}

const ownerOnly = (principal: AccessPrincipal) =>
  principal._tag === "Owner"
    ? Effect.void
    : Effect.fail(new AuthenticationError({ reason: "forbidden" }))

const pluginScope = (principal: AccessPrincipal, scope: M.Scope) => {
  if (principal._tag === "Owner") return Effect.void
  if (
    principal._tag === "Machine" &&
    scope._tag === "Machine" &&
    scope.machineId === principal.machineId
  )
    return Effect.void
  return Effect.fail(new AuthenticationError({ reason: "forbidden" }))
}

const connectionOwner = (
  principal: AccessPrincipal,
  owner: Connections.ConnectionOwner,
  connectionId: string,
) => {
  if (principal._tag === "Client")
    return requireCapability(principal, {
      _tag: "Connector",
      ...owner,
      connectionId,
    })
  if (principal._tag === "Owner") return Effect.void
  if (
    principal._tag === "Machine" &&
    owner.connectorId === principal.machineId &&
    (owner.ownershipGeneration ?? 1) === 1
  )
    return Effect.void
  return Effect.fail(new AuthenticationError({ reason: "forbidden" }))
}

const resumeScope = (principal: AccessPrincipal, shardId: string) =>
  principal._tag !== "Client" || shardId === "key-value-store"
    ? Effect.void
    : Effect.fail(new AuthenticationError({ reason: "forbidden" }))

const noticeActor = (
  principal: AccessPrincipal,
  actor: Notices.NoticeActor,
  scope: M.Scope,
  connectionId: string,
) => {
  if (Schema.is(Notices.Producer)(actor)) {
    if (
      principal._tag !== "Owner" &&
      !(principal._tag === "Machine" && principal.machineId === actor.machineId)
    )
      return Effect.fail(new AuthenticationError({ reason: "forbidden" }))
    return pluginScope(principal, scope)
  }
  return connectionOwner(principal, actor, connectionId)
}

const chatProducer = (principal: AccessPrincipal, execution: ExecutionRef) => {
  if (principal._tag === "Owner") return Effect.void
  if (principal._tag === "Client")
    return requireCapability(principal, {
      _tag: "Executor",
      machineId: execution.machine.machineId,
    })
  if (
    principal._tag === "Machine" &&
    principal.machineId === execution.machine.machineId
  )
    return Effect.void
  return Effect.fail(new AuthenticationError({ reason: "forbidden" }))
}

const ConnectionGet = Schema.Struct({
  owner: Connections.ConnectionOwner,
  ...Connections.Address.fields,
})
const ConnectionUpdate = Schema.Struct({
  owner: Connections.ConnectionOwner,
  ...Connections.Mutation.fields,
})
const ConnectionList = Schema.Struct({
  owner: Connections.ConnectionOwner,
  ...Connections.List.fields,
})
const ConnectionDesignate = Schema.Struct({
  owner: Connections.ConnectionOwner,
  connectionId: M.Identifier,
})
const NoticeIntent = Schema.Struct({
  owner: Notices.NoticeActor,
  ...Notices.Intent.fields,
})
const NoticeAnnouncement = Schema.Struct({
  producer: Notices.Producer,
  ...Notices.Announcement.fields,
})
const NoticeAddress = Schema.Struct({
  owner: Notices.NoticeActor,
  ...Notices.Address.fields,
})
const NoticeList = Schema.Struct({
  owner: Notices.NoticeActor,
  ...Notices.List.fields,
})
const NoticeDeliveries = Schema.Struct({
  owner: Connections.ConnectionOwner,
  ...Notices.DeliveryList.fields,
})
const NoticeReserve = Schema.Struct({
  owner: Connections.ConnectionOwner,
  ...Notices.Reserve.fields,
})
const NoticeAcknowledge = Schema.Struct({
  owner: Connections.ConnectionOwner,
  ...Notices.Acknowledge.fields,
})
const NoticeResolve = Schema.Struct({
  owner: Connections.ConnectionOwner,
  ...Notices.Resolve.fields,
})

export const makePersistenceHandler = Effect.gen(function* () {
  const auth = yield* Authentication
  const plugins = yield* Plugins.PluginStore
  const connections = yield* Connections.ConnectionStore
  const archives = yield* Archives.ImportArchive
  const notices = yield* Notices.Notices
  const chat = yield* Chat.ChatOperations

  const command =
    <A, B>(
      schema: Schema.ConstraintDecoder<A>,
      run: (input: A, principal: AccessPrincipal) => Effect.Effect<B, Failure>,
    ): Route =>
    (request, principal) =>
      jsonInput(request, schema, 128 * 1024).pipe(
        Effect.flatMap((input) => run(input, principal)),
      )
  const ownerCommand =
    <A, B>(
      schema: Schema.ConstraintDecoder<A>,
      run: (input: A) => Effect.Effect<B, Failure>,
    ): Route =>
    (request, principal) =>
      ownerOnly(principal).pipe(
        Effect.andThen(jsonInput(request, schema, 128 * 1024)),
        Effect.flatMap(run),
      )

  const routes: Readonly<Record<string, Route>> = {
    "/api/persistence/chat/post/upload": (request, principal) =>
      Effect.gen(function* () {
        if (request.headers.get("content-type") !== "application/octet-stream")
          return yield* new InputError({ reason: "unsupported_media_type" })
        const header = request.headers.get("x-chad-chat-media")
        if (
          header === null ||
          new TextEncoder().encode(header).byteLength > 32768 ||
          request.body === null
        )
          return yield* new M.PersistenceError({ reason: "invalid_input" })
        const input = yield* M.decode(
          Schema.fromJsonString(Chat.PostUpload),
          yield* Effect.try({
            try: () => decodeURIComponent(header),
            catch: () => new M.PersistenceError({ reason: "invalid_input" }),
          }),
        )
        yield* chatProducer(principal, input.execution)
        const length = request.headers.get("content-length")
        if (length !== null && length !== String(input.file.media.bytes))
          return yield* new M.PersistenceError({ reason: "invalid_input" })
        return yield* chat.uploadPost(
          input.execution.machine.machineId,
          input,
          request.body,
        )
      }),
    "/api/persistence/chat/post/content": command(
      Schema.Struct({
        owner: Connections.ConnectionOwner,
        ...Chat.PostContent.fields,
      }),
      ({ owner, ...input }, principal) =>
        Effect.gen(function* () {
          yield* connectionOwner(principal, owner, input.connectionId)
          const { body, media } = yield* chat.postContent(owner, input)
          return new Response(body, {
            headers: {
              "content-type": "application/octet-stream",
              "content-length": String(media.bytes),
              "x-chad-sha256": media.sha256,
              "cache-control": "no-store",
              "x-content-type-options": "nosniff",
            },
          })
        }),
    ),
    "/api/persistence/chat/media/upload": (request, principal) =>
      Effect.gen(function* () {
        if (request.headers.get("content-type") !== "application/octet-stream")
          return yield* new InputError({ reason: "unsupported_media_type" })
        const header = request.headers.get("x-chad-chat-media")
        if (
          header === null ||
          new TextEncoder().encode(header).byteLength > 32768 ||
          request.body === null
        )
          return yield* new M.PersistenceError({ reason: "invalid_input" })
        const { owner, ...input } = yield* M.decode(
          Schema.fromJsonString(
            Schema.Struct({
              owner: Connections.ConnectionOwner,
              ...Chat.MediaUpload.fields,
            }),
          ),
          yield* Effect.try({
            try: () => decodeURIComponent(header),
            catch: () => new M.PersistenceError({ reason: "invalid_input" }),
          }),
        )
        yield* connectionOwner(principal, owner, input.connectionId)
        const length = request.headers.get("content-length")
        if (length !== null && length !== String(input.media.bytes))
          return yield* new M.PersistenceError({ reason: "invalid_input" })
        return yield* chat.uploadMedia(owner, input, request.body)
      }),
    "/api/persistence/chat/media/content": command(
      Chat.Get,
      (input, principal) =>
        Effect.gen(function* () {
          yield* chatProducer(principal, input.execution)
          const { body, media } = yield* chat.mediaContent(
            input.execution.machine.machineId,
            input,
          )
          return new Response(body, {
            headers: {
              "content-type": "application/octet-stream",
              "content-length": String(media.bytes),
              "x-chad-sha256": media.sha256,
              "cache-control": "no-store",
              "x-content-type-options": "nosniff",
            },
          })
        }),
    ),
    "/api/persistence/chat/enqueue": command(Chat.Request, (input, principal) =>
      chatProducer(principal, input.execution).pipe(
        Effect.andThen(chat.enqueue(input.execution.machine.machineId, input)),
      ),
    ),
    "/api/persistence/chat/get": command(Chat.Get, (input, principal) =>
      chatProducer(principal, input.execution).pipe(
        Effect.andThen(chat.get(input.execution.machine.machineId, input)),
      ),
    ),
    "/api/persistence/chat/deliveries": command(
      Schema.Struct({
        owner: Connections.ConnectionOwner,
        ...Chat.List.fields,
      }),
      ({ owner, ...input }, principal) =>
        connectionOwner(principal, owner, input.connectionId).pipe(
          Effect.andThen(chat.deliveries(owner, input)),
        ),
    ),
    "/api/persistence/chat/reserve": command(
      Schema.Struct({
        owner: Connections.ConnectionOwner,
        ...Chat.Reserve.fields,
      }),
      ({ owner, ...input }, principal) =>
        connectionOwner(principal, owner, input.connectionId).pipe(
          Effect.andThen(chat.reserve(owner, input)),
        ),
    ),
    "/api/persistence/chat/complete": command(
      Schema.Struct({
        owner: Connections.ConnectionOwner,
        ...Chat.Complete.fields,
      }),
      ({ owner, ...input }, principal) =>
        connectionOwner(principal, owner, input.connectionId).pipe(
          Effect.andThen(chat.complete(owner, input)),
        ),
    ),
    "/api/persistence/plugins/begin": command(
      Plugins.Begin,
      (input, principal) =>
        pluginScope(principal, input.scope).pipe(
          Effect.andThen(plugins.begin(input)),
        ),
    ),
    "/api/persistence/plugins/put-chunk": command(
      Plugins.PutChunk,
      (input, principal) =>
        pluginScope(principal, input.scope).pipe(
          Effect.andThen(plugins.putChunk(input)),
        ),
    ),
    "/api/persistence/plugins/commit": command(
      Plugins.GenerationAddress,
      (input, principal) =>
        pluginScope(principal, input.scope).pipe(
          Effect.andThen(plugins.commit(input)),
        ),
    ),
    "/api/persistence/plugins/chunks": command(
      Plugins.ChunkPage,
      (input, principal) =>
        pluginScope(principal, input.scope).pipe(
          Effect.andThen(plugins.chunks(input)),
        ),
    ),
    "/api/persistence/notices/announce": command(
      NoticeAnnouncement,
      ({ producer, ...input }, principal) =>
        noticeActor(
          principal,
          producer,
          {
            _tag: "Machine",
            workspaceId: producer.workspaceId,
            machineId: producer.machineId,
          },
          input.target.connectionId,
        ).pipe(Effect.andThen(notices.announce(producer, input))),
    ),
    "/api/persistence/notices/record-intent": command(
      NoticeIntent,
      ({ owner, ...input }, principal) =>
        noticeActor(
          principal,
          owner,
          input.scope,
          input.target.connectionId,
        ).pipe(
          Effect.andThen(pluginScope(principal, input.scope)),
          Effect.andThen(notices.recordIntent(owner, input)),
        ),
    ),
    "/api/persistence/notices/clear": command(
      NoticeAddress,
      ({ owner, ...input }, principal) =>
        noticeActor(principal, owner, input.scope, input.connectionId).pipe(
          Effect.andThen(pluginScope(principal, input.scope)),
          Effect.andThen(notices.clear(owner, input)),
        ),
    ),
    "/api/persistence/notices/get": command(
      NoticeAddress,
      ({ owner, ...input }, principal) =>
        noticeActor(principal, owner, input.scope, input.connectionId).pipe(
          Effect.andThen(notices.get(owner, input)),
        ),
    ),
    "/api/persistence/notices/list": command(
      NoticeList,
      ({ owner, ...input }, principal) =>
        noticeActor(principal, owner, input.scope, input.connectionId).pipe(
          Effect.andThen(notices.list(owner, input)),
        ),
    ),
    "/api/persistence/notices/deliveries": command(
      NoticeDeliveries,
      ({ owner, ...input }, principal) =>
        connectionOwner(principal, owner, input.connectionId).pipe(
          Effect.andThen(notices.deliveries(owner, input)),
        ),
    ),
    "/api/persistence/notices/reserve": command(
      NoticeReserve,
      ({ owner, ...input }, principal) =>
        connectionOwner(principal, owner, input.connectionId).pipe(
          Effect.andThen(notices.reserve(owner, input)),
        ),
    ),
    "/api/persistence/notices/acknowledge": command(
      NoticeAcknowledge,
      ({ owner, ...input }, principal) =>
        connectionOwner(principal, owner, input.connectionId).pipe(
          Effect.andThen(notices.acknowledge(owner, input)),
        ),
    ),
    "/api/persistence/notices/resolve": ownerCommand(
      NoticeResolve,
      ({ owner, ...input }) => notices.resolve(owner, input),
    ),
    "/api/persistence/plugins/get": command(
      Plugins.Address,
      (input, principal) =>
        pluginScope(principal, input.scope).pipe(
          Effect.andThen(plugins.getHead(input)),
        ),
    ),
    "/api/persistence/plugins/list": command(Plugins.List, (input, principal) =>
      pluginScope(principal, input.scope).pipe(
        Effect.andThen(plugins.listHeads(input)),
      ),
    ),
    "/api/persistence/plugins/compare-and-set": command(
      Plugins.Mutation,
      (input, principal) =>
        pluginScope(principal, input.scope).pipe(
          Effect.andThen(plugins.compareAndSet(input)),
        ),
    ),
    "/api/persistence/connections/designate": ownerCommand(
      ConnectionDesignate,
      ({ owner, connectionId }) =>
        connections.designate(owner, { connectionId }),
    ),
    "/api/persistence/connections/get": command(
      ConnectionGet,
      ({ owner, ...input }, principal) =>
        connectionOwner(principal, owner, input.connectionId).pipe(
          Effect.andThen(resumeScope(principal, input.shardId)),
          Effect.andThen(connections.get(owner, input)),
        ),
    ),
    "/api/persistence/connections/update": command(
      ConnectionUpdate,
      ({ owner, ...input }, principal) =>
        connectionOwner(principal, owner, input.connectionId).pipe(
          Effect.andThen(resumeScope(principal, input.shardId)),
          Effect.andThen(
            principal._tag !== "Owner" &&
              (input.shardId.startsWith("timer-target/") ||
                input.shardId.startsWith("timer-original/"))
              ? Effect.fail(new AuthenticationError({ reason: "forbidden" }))
              : Effect.void,
          ),
          Effect.andThen(connections.update(owner, input)),
        ),
    ),
    "/api/persistence/connections/list": command(
      ConnectionList,
      ({ owner, ...input }, principal) =>
        connectionOwner(principal, owner, input.connectionId).pipe(
          Effect.andThen(
            principal._tag === "Client"
              ? Effect.fail(new AuthenticationError({ reason: "forbidden" }))
              : Effect.void,
          ),
          Effect.andThen(connections.list(owner, input)),
        ),
    ),
    "/api/persistence/archive/register": ownerCommand(
      Archives.Register,
      archives.register,
    ),
    "/api/persistence/archive/source": ownerCommand(
      Archives.Import,
      archives.source,
    ),
    "/api/persistence/archive/retain": ownerCommand(
      Archives.Retain,
      archives.retain,
    ),
    "/api/persistence/archive/seal": ownerCommand(
      Archives.Import,
      archives.seal,
    ),
    "/api/persistence/archive/list-stores": ownerCommand(
      Archives.ListStores,
      archives.listStores,
    ),
    "/api/persistence/archive/export": ownerCommand(
      Archives.Export,
      archives.exportPage,
    ),
  }

  return Effect.fn("PersistenceHttp.handle")(function* (request: Request) {
    const path = new URL(request.url).pathname
    const route = Object.hasOwn(routes, path) ? routes[path] : undefined
    if (route === undefined) return undefined
    return yield* Effect.gen(function* () {
      const credentials = yield* credentialsFromRequest(request)
      const client = yield* authenticateClientCredentials(credentials)
      const principal =
        client ??
        (credentials.machineId === undefined
          ? yield* auth.owner(credentials)
          : yield* auth.machine(credentials))
      if (principal._tag === "Dashboard")
        return yield* new AuthenticationError({ reason: "forbidden" })
      if (request.method !== "POST")
        return json({ error: "method_not_allowed" }, 405, { allow: "POST" })
      const value = yield* route(request, principal)
      return value instanceof Response ? value : json(value ?? null)
    }).pipe(Effect.catch((error) => Effect.succeed(errorResponse(error))))
  })
})
