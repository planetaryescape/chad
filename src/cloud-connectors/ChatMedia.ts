import { createHash } from "node:crypto"
import { ByteSize, Effect, Redacted, Schema, Stream } from "effect"
import {
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpIncomingMessage,
} from "effect/http"
import * as ChatOperation from "./ChatOperation.ts"
import { ConnectorError, type ScopedConfig } from "./Client.ts"
import type { Config } from "../executor/Config.ts"

/** Uploads private bytes only for the caller's newly acquired download reservation. */
export const make = Effect.fn("CloudConnector.ChatMedia.make")(function* (
  config: ScopedConfig | Config,
) {
  const http = yield* HttpClient.HttpClient
  const identity =
    "clientId" in config
      ? {
          header: "x-chad-client-id",
          id: config.clientId,
          connectorId: config.connectorId,
        }
      : {
          header: "x-chad-machine-id",
          id: config.machineId,
          connectorId: config.machineId,
        }
  return Effect.fn("CloudConnector.ChatMedia.upload")(
    function* (record: ChatOperation.Record, content: Uint8Array) {
      const operation = record.request.operation
      if (
        record.phase !== "Reserved" ||
        record.reservationId === null ||
        operation._tag !== "download" ||
        content.byteLength > operation.maxBytes ||
        content.byteLength > ChatOperation.maxMediaBytes
      )
        return yield* new ConnectorError({ reason: "InvalidInput" })
      const media: ChatOperation.MediaRef = {
        sha256: createHash("sha256").update(content).digest("hex"),
        bytes: content.byteLength,
      }
      const response = yield* http
        .execute(
          HttpClientRequest.post(
            config.url + "/api/persistence/chat/media/upload",
          ).pipe(
            HttpClientRequest.bearerToken(Redacted.value(config.token)),
            HttpClientRequest.setHeader(identity.header, identity.id),
            HttpClientRequest.setHeader(
              "x-chad-chat-media",
              encodeURIComponent(
                JSON.stringify({
                  owner: {
                    workspaceId: record.request.target.workspaceId,
                    connectorId: identity.connectorId,
                    ...(!("ownershipGeneration" in config) ||
                    config.ownershipGeneration === undefined
                      ? {}
                      : { ownershipGeneration: config.ownershipGeneration }),
                  },
                  workspaceId: record.request.target.workspaceId,
                  id: record.request.id,
                  connectionId: record.request.target.connectionId,
                  reservationId: record.reservationId,
                  media,
                }),
              ),
            ),
            HttpClientRequest.bodyUint8Array(
              content,
              "application/octet-stream",
            ),
          ),
        )
        .pipe(
          Effect.mapError(() => new ConnectorError({ reason: "Transport" })),
        )
      yield* HttpClientResponse.matchStatus(response, {
        "2xx": () => Effect.void,
        orElse: (response) =>
          Effect.fail(
            new ConnectorError({
              reason: "Rejected",
              status: response.status,
            }),
          ),
      })
      const stored = yield* response.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(ChatOperation.MediaRef)),
        Effect.mapError(
          () => new ConnectorError({ reason: "InvalidResponse" }),
        ),
      )
      if (stored.sha256 !== media.sha256 || stored.bytes !== media.bytes)
        return yield* new ConnectorError({ reason: "InvalidResponse" })
      return stored
    },
    Effect.timeoutOrElse({
      duration: "15 seconds",
      orElse: () => new ConnectorError({ reason: "Transport" }),
    }),
    Effect.provideService(
      HttpIncomingMessage.MaxBodySize,
      ByteSize.kibibytes(2),
    ),
  )
})

/** Reads staged post bytes only through the caller's current reservation. */
export const makeReader = Effect.fn("CloudConnector.ChatMedia.makeReader")(
  function* (config: ScopedConfig | Config) {
    const http = yield* HttpClient.HttpClient
    const url = config.url
    const token = config.token
    const identity =
      "clientId" in config
        ? {
            header: "x-chad-client-id",
            id: config.clientId,
            connectorId: config.connectorId,
            ownershipGeneration: config.ownershipGeneration,
          }
        : {
            header: "x-chad-machine-id",
            id: config.machineId,
            connectorId: config.machineId,
            ownershipGeneration: undefined,
          }
    return Effect.fn("CloudConnector.ChatMedia.read")(
      function* (raw: ChatOperation.Record, index: number) {
        const invalidInput = () =>
          new ConnectorError({ reason: "InvalidInput" })
        const invalidResponse = () =>
          new ConnectorError({ reason: "InvalidResponse" })
        const record = yield* Schema.decodeEffect(ChatOperation.Record)(
          raw,
        ).pipe(Effect.mapError(invalidInput))
        const operation = record.request.operation
        if (
          record.phase !== "Reserved" ||
          record.reservationId === null ||
          operation._tag !== "post"
        )
          return yield* invalidInput()
        const input = yield* Schema.decodeEffect(ChatOperation.PostContent)({
          workspaceId: record.request.target.workspaceId,
          id: record.request.id,
          connectionId: record.request.target.connectionId,
          reservationId: record.reservationId,
          index,
        }).pipe(Effect.mapError(invalidInput))
        const file = operation.files?.[input.index]
        if (file === undefined) return yield* invalidInput()
        const media = file.media
        const response = yield* http
          .execute(
            HttpClientRequest.post(
              url + "/api/persistence/chat/post/content",
            ).pipe(
              HttpClientRequest.bearerToken(Redacted.value(token)),
              HttpClientRequest.setHeader(identity.header, identity.id),
              HttpClientRequest.bodyJsonUnsafe({
                owner: {
                  workspaceId: input.workspaceId,
                  connectorId: identity.connectorId,
                  ...(identity.ownershipGeneration === undefined
                    ? {}
                    : { ownershipGeneration: identity.ownershipGeneration }),
                },
                ...input,
              }),
            ),
          )
          .pipe(
            Effect.mapError(() => new ConnectorError({ reason: "Transport" })),
          )
        yield* HttpClientResponse.matchStatus(response, {
          "2xx": () => Effect.void,
          orElse: (response) =>
            Effect.fail(
              new ConnectorError({
                reason: "Rejected",
                status: response.status,
              }),
            ),
        })
        if (
          response.headers["content-type"] !== "application/octet-stream" ||
          (response.headers["content-length"] !== undefined &&
            response.headers["content-length"] !== String(media.bytes)) ||
          response.headers["x-chad-sha256"] !== media.sha256
        )
          return yield* invalidResponse()
        const chunks: Array<Uint8Array> = []
        let received = 0
        const hash = createHash("sha256")
        yield* response.stream.pipe(
          Stream.mapError(invalidResponse),
          Stream.runForEach((chunk) => {
            received += chunk.byteLength
            if (received > media.bytes) return Effect.fail(invalidResponse())
            hash.update(chunk)
            chunks.push(chunk)
            return Effect.void
          }),
        )
        if (received !== media.bytes || hash.digest("hex") !== media.sha256)
          return yield* invalidResponse()
        const content = new Uint8Array(received)
        let offset = 0
        for (const chunk of chunks) {
          content.set(chunk, offset)
          offset += chunk.byteLength
        }
        return content
      },
      Effect.timeoutOrElse({
        duration: "15 seconds",
        orElse: () => new ConnectorError({ reason: "Transport" }),
      }),
    )
  },
)
