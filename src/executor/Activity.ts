import { ByteSize, Effect, Layer, Redacted, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpIncomingMessage } from "effect/http"
import * as Native from "../Activity.ts"
import type { Config } from "./Config.ts"

const Failure = Schema.Struct({
  error: Schema.Struct({
    reason: Schema.Literals([
      "invalid_input",
      "unavailable",
      "invalid_metadata",
    ]),
  }),
})

export const make = Effect.fn("CloudExecutor.Activity.make")(function* (
  config: Config,
) {
  const http = yield* HttpClient.HttpClient
  const recent = Effect.fn("CloudExecutor.Activity.recent")(
    function* (raw: Native.Recent) {
      const input = yield* Schema.decodeEffect(Native.Recent, {
        onExcessProperty: "error",
      })(raw).pipe(
        Effect.mapError(
          () => new Native.Unavailable({ reason: "invalid_input" }),
        ),
      )
      const parameters = {
        limit: String(input.limit),
        ...(input.before === undefined
          ? {}
          : { before: JSON.stringify(input.before) }),
      }
      const response = yield* http
        .execute(
          HttpClientRequest.get(`${config.url}/api/activity/machine`).pipe(
            HttpClientRequest.bearerToken(Redacted.value(config.token)),
            HttpClientRequest.setHeader("x-chad-machine-id", config.machineId),
            HttpClientRequest.setHeader("x-chad-protocol-version", "1"),
            HttpClientRequest.acceptJson,
            HttpClientRequest.setUrlParams(parameters),
          ),
        )
        .pipe(
          Effect.mapError(
            () => new Native.Unavailable({ reason: "unavailable" }),
          ),
        )
      if (response.status < 200 || response.status >= 300) {
        const failure = yield* response.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Failure)),
          Effect.option,
        )
        return yield* new Native.Unavailable({
          reason:
            failure._tag === "Some"
              ? failure.value.error.reason
              : "unavailable",
        })
      }
      return yield* response.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Native.Page)),
        Effect.mapError(
          () => new Native.Unavailable({ reason: "invalid_metadata" }),
        ),
      )
    },
    Effect.timeoutOrElse({
      duration: "15 seconds",
      orElse: () => new Native.Unavailable({ reason: "unavailable" }),
    }),
    Effect.provideService(
      HttpIncomingMessage.MaxBodySize,
      ByteSize.mebibytes(2),
    ),
  )
  return Native.Activity.of({ recent })
})

export const layer = (config: Config) =>
  Layer.effect(Native.Activity, make(config))
