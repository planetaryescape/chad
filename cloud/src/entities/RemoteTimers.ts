import { ByteSize, Effect, Redacted, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpIncomingMessage } from "effect/http"
import * as P from "../execution/Protocol.ts"
import { List, Page } from "./DirectoryProtocol.ts"
import { Cancel, Queue, Save, State } from "./TimerProtocol.ts"

export class RemoteTimerError extends Schema.TaggedError<RemoteTimerError>()(
  "RemoteTimerError",
  {
    reason: Schema.Literals([
      "Forbidden",
      "NotFound",
      "InvalidInput",
      "RevisionConflict",
      "OperationConflict",
      "QueueFull",
      "Unavailable",
      "InvalidResponse",
    ]),
  },
) {}

const Failure = Schema.Struct({
  error: Schema.Struct({
    reason: Schema.String.check(Schema.isMaxLength(128)),
  }),
})
const rejection = (status: number, reason: string) => {
  if (status === 401 || status === 403)
    return new RemoteTimerError({ reason: "Forbidden" })
  if (status === 404) return new RemoteTimerError({ reason: "NotFound" })
  if (status === 429) return new RemoteTimerError({ reason: "QueueFull" })
  if (status === 400) return new RemoteTimerError({ reason: "InvalidInput" })
  if (status === 409 && reason === "RevisionConflict") {
    return new RemoteTimerError({ reason: "RevisionConflict" })
  }
  if (status === 409 && reason === "OperationConflict") {
    return new RemoteTimerError({ reason: "OperationConflict" })
  }
  return new RemoteTimerError({ reason: "Unavailable" })
}

export const make = Effect.fn("RemoteTimers.make")(function* (config: {
  readonly url: URL
  readonly credential: Redacted.Redacted<string>
  readonly currentExecution: Effect.Effect<
    Schema.Codec.Encoded<typeof P.ExecutionRef>,
    RemoteTimerError
  >
}) {
  const http = yield* HttpClient.HttpClient
  const request = Effect.fn("RemoteTimers.request")(
    function* <A>(path: string, body: unknown, schema: Schema.Codec<A>) {
      const execution = yield* config.currentExecution
      const parsed = yield* Schema.decodeUnknownEffect(P.ExecutionRef)(
        execution,
      ).pipe(
        Effect.mapError(() => new RemoteTimerError({ reason: "Forbidden" })),
      )
      const response = yield* http
        .execute(
          HttpClientRequest.post(
            new URL(`/api/timers/${path}`, config.url),
          ).pipe(
            HttpClientRequest.bodyJsonUnsafe(body),
            HttpClientRequest.bearerToken(config.credential),
            HttpClientRequest.setHeader(
              "x-chad-machine-id",
              parsed.machine.machineId,
            ),
            HttpClientRequest.setHeader(
              "x-chad-execution",
              JSON.stringify(parsed),
            ),
            HttpClientRequest.setHeader("x-chad-protocol-version", "1"),
            HttpClientRequest.acceptJson,
          ),
        )
        .pipe(
          Effect.mapError(
            () => new RemoteTimerError({ reason: "Unavailable" }),
          ),
        )
      if (response.status !== 200) {
        const reason = yield* response.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Failure)),
          Effect.map((value) => value.error.reason),
          Effect.orElseSucceed(() => ""),
        )
        return yield* rejection(response.status, reason)
      }
      return yield* response.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(schema)),
        Effect.mapError(
          () => new RemoteTimerError({ reason: "InvalidResponse" }),
        ),
      )
    },
    Effect.provideService(
      HttpIncomingMessage.MaxBodySize,
      ByteSize.mebibytes(2),
    ),
  )
  return {
    save: (timerId: string, command: Save) =>
      request(
        "save",
        {
          timerId,
          command: {
            operationId: command.operationId,
            expectedRevision: command.expectedRevision,
            definition: command.definition,
          },
        },
        Schema.Int,
      ),
    cancel: (timerId: string, command: Cancel) =>
      request(
        "cancel",
        {
          timerId,
          command: {
            operationId: command.operationId,
            expectedRevision: command.expectedRevision,
          },
        },
        Schema.Int,
      ),
    queue: (timerId: string, command: Queue) =>
      request(
        "queue",
        { timerId, command: { run: command.run } },
        Schema.Null,
      ).pipe(Effect.asVoid),
    inspect: (timerId: string) => request("inspect", { timerId }, State),
    list: (input: List) =>
      request(
        "list",
        {
          after: input.after,
          limit: input.limit,
        },
        Page,
      ),
  }
})
