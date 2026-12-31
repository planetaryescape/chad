import { ByteSize, Context, Effect, Layer, Redacted, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpIncomingMessage } from "effect/http"
import type { Config } from "../executor/Config.ts"
import { Command, Control, ModelSettings } from "../executor/Wire.ts"
import * as RequestTiming from "../executor/RequestTiming.ts"

export interface ScopedConfig {
  readonly url: string
  readonly connectorId: string
  readonly clientId: string
  readonly token: Redacted.Redacted<string>
  readonly ownershipGeneration?: number
}

const Id = Schema.NonEmptyString.check(Schema.isMaxLength(256))
const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
export const ChatSource = Schema.TaggedStruct("ChatSource", {
  version: Schema.Literal(1),
  connection: Id,
  platform: Schema.Literal("discord"),
  threadId: Id,
  messageId: Id,
  actorId: Id,
  attachments: Schema.Array(Id).check(Schema.isMaxLength(100)),
})
export const Incoming = Schema.Struct({
  workspaceId: Id,
  connectionId: Id,
  actorId: Id,
  threadId: Id,
  messageId: Id,
  text: Schema.String.check(Schema.isMaxLength(16_384)),
  platform: Schema.optionalKey(Schema.Literal("discord")),
  command: Schema.optionalKey(
    Schema.Literals(["stop", "reset", "status", "safe", "model", "mention"]),
  ),
  model: Schema.optionalKey(ModelSettings),
  threadKind: Schema.optionalKey(
    Schema.Literals(["channel", "thread", "direct"]),
  ),
  attachments: Schema.optionalKey(
    Schema.Array(Id).check(Schema.isMaxLength(100)),
  ),
}).check(
  Schema.makeFilter(
    (input) =>
      (input.text.length > 0 ||
        (input.attachments?.length ?? 0) > 0 ||
        input.command !== undefined) &&
      (input.command !== "status" ||
        (input.text === "" && (input.attachments?.length ?? 0) === 0)) &&
      (input.command !== "safe" ||
        (["", "on", "off"].includes(input.text) &&
          (input.attachments?.length ?? 0) === 0)) &&
      (input.command === "model" || input.model === undefined) &&
      (input.command !== "model" ||
        (input.text === "" && (input.attachments?.length ?? 0) === 0)) &&
      (input.command === "mention" || input.threadKind === undefined) &&
      (input.command !== "mention" ||
        (["", "on", "off"].includes(input.text) &&
          (input.attachments?.length ?? 0) === 0)),
  ),
)
export const Record = Schema.Struct({
  connectionId: Id,
  shardId: Id,
  revision: Revision,
  resume: Schema.NullOr(
    Schema.TaggedStruct("Json", {
      content: Schema.Json,
    }),
  ),
})
const AdmittedRequest = Schema.Struct({
  sessionId: Id,
  requestKey: Id,
  turnId: Id,
  payload: Schema.Union([
    Schema.TaggedStruct("Message", {
      text: Schema.String,
      source: Id,
      metadata: Schema.optionalKey(Schema.Json),
    }),
    Command,
  ]),
  createdAt: Revision,
})
const Session = Schema.Struct({
  sessionId: Id,
  threadId: Id,
  machineId: Id,
  revision: Revision,
  ended: Schema.Boolean,
  successorId: Schema.NullOr(Id),
})
export const Accepted = Schema.TaggedUnion({
  Admitted: { request: AdmittedRequest },
  Steered: { control: Control },
  StopRequested: { sessionId: Id, control: Schema.NullOr(Control) },
  Reset: {
    session: Session,
    previousSessionId: Schema.optionalKey(Id),
    reset: Schema.optionalKey(
      Schema.Struct({ previousSessionId: Id, operationId: Id }),
    ),
  },
  Imported: {
    sessionId: Id,
    sourceKey: Schema.NonEmptyString.check(Schema.isMaxLength(2048)),
    disposition: Schema.Literals([
      "Completed",
      "Steered",
      "PromptConsumed",
      "CommandConsumed",
      "Pending",
      "Cancelled",
    ]),
  },
})
export class ConnectorError extends Schema.TaggedError<ConnectorError>()(
  "ConnectorError",
  {
    reason: Schema.Literals([
      "InvalidInput",
      "InvalidResponse",
      "Transport",
      "Rejected",
    ]),
    status: Schema.optionalKey(Schema.Int),
  },
) {}

export class Client extends Context.Service<
  Client,
  {
    readonly initializeMentions: (
      workspaceId: string,
      connectionId: string,
      channels: ReadonlyArray<string>,
    ) => Effect.Effect<void, ConnectorError>
    readonly mentionPolicy: (input: {
      readonly workspaceId: string
      readonly connectionId: string
      readonly actorId: string
      readonly threadId: string
    }) => Effect.Effect<
      { readonly initialized: boolean; readonly listed: boolean },
      ConnectorError
    >
    readonly get: (
      workspaceId: string,
      connectionId: string,
    ) => Effect.Effect<typeof Record.Type | null, ConnectorError>
    readonly update: (
      workspaceId: string,
      connectionId: string,
      expectedRevision: number,
      content: Schema.Json,
    ) => Effect.Effect<typeof Record.Type, ConnectorError>
    readonly ingest: (
      input: typeof Incoming.Type,
    ) => Effect.Effect<typeof Accepted.Type, ConnectorError>
  }
>()("chad/cloud-connectors/Client") {}

export const makeRequest = Effect.fnUntraced(function* (
  config: Config | ScopedConfig,
) {
  const http = yield* HttpClient.HttpClient
  const identity =
    "clientId" in config
      ? { header: "x-chad-client-id", id: config.clientId }
      : { header: "x-chad-machine-id", id: config.machineId }
  return Effect.fnUntraced(
    function* <A>(path: string, schema: Schema.Codec<A>, body: unknown) {
      const parsed = yield* Schema.decodeUnknownEffect(Schema.Json)(body).pipe(
        Effect.mapError(() => new ConnectorError({ reason: "InvalidInput" })),
      )
      const response = yield* http
        .execute(
          HttpClientRequest.post(config.url + path).pipe(
            HttpClientRequest.bearerToken(Redacted.value(config.token)),
            HttpClientRequest.setHeader(identity.header, identity.id),
            HttpClientRequest.bodyJsonUnsafe(parsed),
          ),
        )
        .pipe(
          Effect.mapError(() => new ConnectorError({ reason: "Transport" })),
        )
      if (response.status < 200 || response.status >= 300)
        return yield* new ConnectorError({
          reason: "Rejected",
          status: response.status,
        })
      return yield* response.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(schema)),
        Effect.mapError(
          () => new ConnectorError({ reason: "InvalidResponse" }),
        ),
      )
    },
    Effect.timeoutOrElse({
      duration: "15 seconds",
      orElse: () => new ConnectorError({ reason: "Transport" }),
    }),
    Effect.provideService(
      HttpIncomingMessage.MaxBodySize,
      ByteSize.mebibytes(2),
    ),
  )
})

export const layer = (config: Config | ScopedConfig) =>
  Layer.effect(
    Client,
    Effect.gen(function* () {
      const post = yield* makeRequest(config)
      const connectorId =
        "clientId" in config ? config.connectorId : config.machineId
      const owner = (workspaceId: string) => ({
        workspaceId,
        connectorId,
        ...("clientId" in config && config.ownershipGeneration !== undefined
          ? { ownershipGeneration: config.ownershipGeneration }
          : {}),
      })
      return Client.of({
        initializeMentions: (workspaceId, connectionId, channels) =>
          post(
            "/api/connections/mentions/initialize",
            Schema.Struct({ initialized: Schema.Literal(true) }),
            { workspaceId, connectionId, channels },
          ).pipe(Effect.asVoid),
        mentionPolicy: (input) =>
          post(
            "/api/connections/mentions/read",
            Schema.Struct({
              initialized: Schema.Boolean,
              listed: Schema.Boolean,
            }),
            input,
          ),
        get: (workspaceId, connectionId) =>
          post("/api/persistence/connections/get", Schema.NullOr(Record), {
            owner: owner(workspaceId),
            connectionId,
            shardId: "key-value-store",
          }),
        update: (workspaceId, connectionId, expectedRevision, content) =>
          post("/api/persistence/connections/update", Record, {
            owner: owner(workspaceId),
            connectionId,
            shardId: "key-value-store",
            expectedRevision,
            resume: { _tag: "Json", content },
          }),
        ingest: (input) =>
          Schema.decodeEffect(Incoming, { onExcessProperty: "error" })(
            input,
          ).pipe(
            Effect.mapError(
              () => new ConnectorError({ reason: "InvalidInput" }),
            ),
            Effect.flatMap((parsed) =>
              RequestTiming.measure(
                "/api/connections/ingest",
                post("/api/connections/ingest", Accepted, parsed),
              ),
            ),
          ),
      })
    }),
  )
