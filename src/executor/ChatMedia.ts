import { createHash } from "node:crypto"
import { Effect, Redacted, Schema, Stream } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import * as ChatOperation from "../cloud-connectors/ChatOperation.ts"
import type { Config } from "./Config.ts"
import { CloudError } from "./Protocol.ts"

/** Reads execution-scoped private media, verifying the full response against its result ref. */
export const make = Effect.fn("CloudExecutor.ChatMedia.make")(function* (
  config: Config,
) {
  const http = yield* HttpClient.HttpClient
  return Effect.fn("CloudExecutor.ChatMedia.read")(
    function* (
      raw: typeof ChatOperation.Get.Type,
      expected: ChatOperation.MediaRef,
    ) {
      const invalidInput = () =>
        new CloudError({ operation: "chat-media", reason: "InvalidInput" })
      const invalidResponse = () =>
        new CloudError({ operation: "chat-media", reason: "InvalidResponse" })
      const input = yield* Schema.decodeEffect(ChatOperation.Get, {
        onExcessProperty: "error",
      })(raw).pipe(Effect.mapError(invalidInput))
      const media = yield* Schema.decodeEffect(ChatOperation.MediaRef)(
        expected,
      ).pipe(Effect.mapError(invalidInput))
      if (input.execution.machine.machineId !== config.machineId)
        return yield* new CloudError({
          operation: "chat-media",
          reason: "WrongExecution",
        })
      const response = yield* http
        .execute(
          HttpClientRequest.post(
            config.url + "/api/persistence/chat/media/content",
          ).pipe(
            HttpClientRequest.bearerToken(Redacted.value(config.token)),
            HttpClientRequest.setHeader("x-chad-machine-id", config.machineId),
            HttpClientRequest.setHeader("x-chad-protocol-version", "1"),
            HttpClientRequest.bodyJsonUnsafe(input),
          ),
        )
        .pipe(
          Effect.mapError(
            () =>
              new CloudError({ operation: "chat-media", reason: "Transport" }),
          ),
        )
      yield* HttpClientResponse.matchStatus(response, {
        "2xx": () => Effect.void,
        orElse: (response) =>
          Effect.fail(
            new CloudError({
              operation: "chat-media",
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
      orElse: () =>
        new CloudError({ operation: "chat-media", reason: "Transport" }),
    }),
  )
})
