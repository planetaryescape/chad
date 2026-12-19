import { ByteSize, Effect, Redacted, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpIncomingMessage } from "effect/http"
import type { Config } from "./Config.ts"
import { CloudError, ExecutionRef } from "./Protocol.ts"

export const make = Effect.fnUntraced(function* (
  config: Config,
  current?: Effect.Effect<ExecutionRef, CloudError>,
) {
  const http = yield* HttpClient.HttpClient
  return Effect.fnUntraced(
    function* <A>(path: string, body: unknown, schema: Schema.Codec<A>) {
      const parsed = yield* Schema.decodeUnknownEffect(Schema.Json)(body).pipe(
        Effect.mapError(
          () => new CloudError({ operation: path, reason: "InvalidInput" }),
        ),
      )
      let request = HttpClientRequest.post(config.url + path).pipe(
        HttpClientRequest.bearerToken(Redacted.value(config.token)),
        HttpClientRequest.setHeader("x-chad-machine-id", config.machineId),
        HttpClientRequest.setHeader("x-chad-protocol-version", "1"),
        HttpClientRequest.bodyJsonUnsafe(parsed),
        HttpClientRequest.acceptJson,
      )
      if (current !== undefined) {
        const execution = yield* current
        if (execution.machine.machineId !== config.machineId) {
          return yield* new CloudError({
            operation: path,
            reason: "WrongExecution",
          })
        }
        request = HttpClientRequest.setHeader(
          request,
          "x-chad-execution",
          JSON.stringify(execution),
        )
      }
      const response = yield* http
        .execute(request)
        .pipe(
          Effect.mapError(
            () => new CloudError({ operation: path, reason: "Transport" }),
          ),
        )
      if (response.status < 200 || response.status >= 300) {
        return yield* new CloudError({
          operation: path,
          reason: "Rejected",
          status: response.status,
        })
      }
      return yield* response.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(schema)),
        Effect.mapError(
          () => new CloudError({ operation: path, reason: "InvalidResponse" }),
        ),
      )
    },
    Effect.timeoutOrElse({
      duration: "15 seconds",
      orElse: () =>
        new CloudError({ operation: "remote", reason: "Transport" }),
    }),
    Effect.provideService(
      HttpIncomingMessage.MaxBodySize,
      ByteSize.mebibytes(2),
    ),
  )
})
