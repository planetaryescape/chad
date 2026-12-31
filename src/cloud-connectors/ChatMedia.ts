import { createHash } from "node:crypto"
import { ByteSize, Effect, Redacted, Schema } from "effect"
import {
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpIncomingMessage,
} from "effect/http"
import * as ChatOperation from "./ChatOperation.ts"
import { ConnectorError, type ScopedConfig } from "./Client.ts"

/** Uploads private bytes only for the caller's newly acquired download reservation. */
export const make = Effect.fn("CloudConnector.ChatMedia.make")(function* (
  config: ScopedConfig,
) {
  const http = yield* HttpClient.HttpClient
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
            HttpClientRequest.setHeader("x-chad-client-id", config.clientId),
            HttpClientRequest.setHeader(
              "x-chad-chat-media",
              encodeURIComponent(
                JSON.stringify({
                  owner: {
                    workspaceId: record.request.target.workspaceId,
                    connectorId: config.connectorId,
                    ...(config.ownershipGeneration === undefined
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
