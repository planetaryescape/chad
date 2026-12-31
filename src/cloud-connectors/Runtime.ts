import {
  Context,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Redacted,
  Schedule,
  Schema,
} from "effect"
import { Chat, ChatAdapter, ChatHandler, ChatInteraction } from "effect/chat"
import { HttpClient } from "effect/http"
import type { Socket } from "effect/socket"
import type { Connection } from "../Connections.ts"
import * as Messages from "../Messages.ts"
import { Timings } from "../Timings.ts"
import * as Chats from "../daemon/Chats.ts"
import * as Notices from "../daemon/Notices.ts"
import * as ChatDelivery from "./ChatDelivery.ts"
import * as Connector from "./Client.ts"
import * as Commands from "./Commands.ts"
import * as Delivery from "./Delivery.ts"
import * as Ingress from "./Ingress.ts"
import * as Interactions from "./Interactions.ts"

const Id = Schema.NonEmptyString.check(Schema.isMaxLength(256))
const Secret = Schema.RedactedFromValue(Schema.NonEmptyString)
const addressSchema = Schema.Struct({ workspaceId: Id, connectionId: Id })
export const Enrollment = Schema.Struct({
  url: Schema.URLFromString.check(
    Schema.makeFilter(
      (url) =>
        url.username === "" &&
        url.password === "" &&
        url.search === "" &&
        url.hash === "" &&
        (url.protocol === "https:" ||
          (url.protocol === "http:" &&
            ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))),
    ),
  ),
  workspaceId: Id,
  connectorId: Id,
  clientId: Id,
  token: Secret,
  ownershipGeneration: Schema.Int.check(Schema.isGreaterThan(0)),
  connectionId: Id,
})
export const Settings = Schema.Struct({
  ...Enrollment.fields,
  botToken: Secret,
})

export const load = Effect.fn("CloudConnector.Runtime.load")(function* (
  path: string,
  botToken?: Redacted.Redacted<string>,
) {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.readFileString(path).pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.fromJsonString(
          Schema.Struct({
            ...Enrollment.fields,
            botToken: Schema.optionalKey(Secret),
          }),
        ),
        { onExcessProperty: "error" },
      ),
    ),
    Effect.flatMap((saved) => {
      const token = botToken ?? saved.botToken
      return Schema.decodeUnknownEffect(Schema.Struct({ botToken: Secret }))({
        botToken: token === undefined ? undefined : Redacted.value(token),
      }).pipe(Effect.map(({ botToken }) => ({ ...saved, botToken })))
    }),
    Effect.mapError(
      () => new Connector.ConnectorError({ reason: "InvalidInput" }),
    ),
  )
})

type Platform = (
  connection: Connection,
) => Layer.Layer<
  never,
  never,
  | Chat.Chat
  | ChatAdapter.Registry
  | ChatHandler.ChatHandler
  | ChatInteraction.Handler
  | Connector.Client
  | HttpClient.HttpClient
  | Socket.WebSocketConstructor
>

/** Only connection-scoped transport and provider adapters, with no executor composition. */
export const run = Effect.fn("CloudConnector.Runtime.run")(function* (options: {
  readonly settings: typeof Settings.Type
  readonly platform: Platform
}) {
  const { settings } = options
  const config: Connector.ScopedConfig = {
    url: settings.url.toString().replace(/\/$/, ""),
    connectorId: settings.connectorId,
    clientId: settings.clientId,
    token: settings.token,
    ownershipGeneration: settings.ownershipGeneration,
  }
  const refused = yield* Deferred.make<void>()
  const http = (yield* HttpClient.HttpClient).pipe(
    HttpClient.transform((effect, request) =>
      effect.pipe(
        Effect.tap((response) =>
          request.url.startsWith(config.url + "/") &&
          (response.status === 401 || response.status === 403)
            ? Deferred.succeed(refused, undefined)
            : Effect.void,
        ),
      ),
    ),
  )
  const serve = Effect.gen(function* () {
    const context = yield* Layer.build(Connector.layer(config))
    const client = Context.get(context, Connector.Client)
    const request = yield* Connector.makeRequest(config)
    const address = {
      workspaceId: settings.workspaceId,
      connectionId: settings.connectionId,
    }
    const Policy = Schema.Struct({
      ...addressSchema.fields,
      actorIds: Schema.Array(Id).check(Schema.isMaxLength(100)),
      revision: Schema.Int.check(Schema.isGreaterThan(0)),
    })
    let owners: ReadonlyArray<string> = []
    const refresh = Effect.fn("CloudConnector.Runtime.refresh")(function* () {
      const policy = yield* request(
        "/api/connections/policy",
        Schema.NullOr(Policy),
        address,
      )
      if (
        policy === null ||
        policy.workspaceId !== address.workspaceId ||
        policy.connectionId !== address.connectionId
      ) {
        yield* Deferred.succeed(refused, undefined)
        return yield* new Connector.ConnectorError({
          reason: "InvalidResponse",
        })
      }
      owners = policy.actorIds
    })
    yield* refresh()
    yield* client.initializeMentions(
      settings.workspaceId,
      settings.connectionId,
      [],
    )
    const connection: Connection = {
      name: settings.connectionId,
      kind: "discord",
      token: Redacted.value(settings.botToken),
      owners,
    }
    const running = yield* Chats.make((connection, live) => {
      const active = { ...live, owners: () => owners }
      const handlers = Layer.unwrap(
        Commands.make({
          ...address,
          connection: active,
          client,
          claim: (input) =>
            request(
              "/api/connections/commands/claim",
              Schema.Struct({ claimed: Schema.Boolean }),
              {
                ...address,
                threadId: input.thread.id,
                actorId: input.userId,
                eventId: input.eventId,
                command: input.command,
              },
            ).pipe(Effect.map(({ claimed }) => claimed)),
          // Executors discover reset markers from Cloudflare independently.
          accepted: () => Effect.void,
        }).pipe(
          Effect.map((intake) =>
            Layer.merge(
              Interactions.layer(active, intake),
              Ingress.layer(
                settings.workspaceId,
                active,
                client,
                undefined,
                (event, text) =>
                  intake
                    .text(event, text)
                    .pipe(
                      Effect.mapError(() => new ChatHandler.NotAccepted({})),
                    ),
              ),
            ),
          ),
        ),
      )
      return options
        .platform(connection)
        .pipe(
          Layer.provide(handlers),
          Layer.provide(Layer.succeedContext(context)),
        )
    })
    yield* running.set([connection])
    const currentConnections = () =>
      running.list().map((connection) => ({ ...connection, owners }))
    const notices = yield* Delivery.make({
      config,
      workspaceId: settings.workspaceId,
      connections: [settings.connectionId],
      post: Notices.post(running.chats, currentConnections),
    })
    const chat = yield* ChatDelivery.make({
      config,
      workspaceId: settings.workspaceId,
      connections: [settings.connectionId],
      chats: running.chats,
    })
    const timings = yield* Timings
    yield* Effect.logInfo(Messages.connectorStarted)
    yield* Effect.forEach(
      [refresh(), notices.flush(), chat.flush()],
      (work) =>
        work.pipe(
          Effect.catch(() =>
            Effect.logWarning(Messages.connectorAwaitingCloud),
          ),
        ),
      { concurrency: "unbounded" },
    ).pipe(Effect.repeat({ schedule: Schedule.spaced(timings.messagePoll) }))
  }).pipe(Effect.scoped, Effect.provideService(HttpClient.HttpClient, http))
  return yield* Effect.raceFirst(
    serve,
    Deferred.await(refused).pipe(
      Effect.andThen(new Connector.ConnectorError({ reason: "Rejected" })),
    ),
  )
})
