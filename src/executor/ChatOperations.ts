import { Effect, Schedule, Schema } from "effect"
import * as Chat from "../cloud-connectors/ChatOperation.ts"
import { canonicalJson } from "../shared/HistoryCodec.ts"
import type { Config } from "./Config.ts"
import { CloudError } from "./Protocol.ts"
import * as RemoteHttp from "./RemoteHttp.ts"

/** Waits for one immutable intent. A timeout or cancellation never allocates a replacement. */
export const make = Effect.fn("CloudExecutor.ChatOperations.make")(function* (
  config: Config,
) {
  const post = yield* RemoteHttp.make(config)
  return Effect.fn("CloudExecutor.ChatOperations.run")(function* (
    raw: Chat.Request,
  ) {
    const input = yield* Schema.decodeEffect(Chat.Request, {
      onExcessProperty: "error",
    })(raw).pipe(
      Effect.mapError(
        () => new CloudError({ operation: "chat", reason: "InvalidInput" }),
      ),
    )
    if (input.execution.machine.machineId !== config.machineId)
      return yield* new CloudError({
        operation: "chat",
        reason: "WrongExecution",
      })
    const record = Chat.Record.check(
      Schema.makeFilter(
        (value) => canonicalJson(value.request) === canonicalJson(input),
      ),
    )
    // Only the HTTP intent/read is retried. Neither call invokes the provider.
    const request = (path: string, body: unknown) =>
      post(path, body, record).pipe(
        Effect.retry({
          schedule: Schedule.exponential("100 millis").pipe(
            Schedule.upTo({ times: 2 }),
          ),
          while: (error) =>
            error.reason === "Transport" ||
            (error.reason === "Rejected" && (error.status ?? 0) >= 500),
        }),
      )
    const queued = yield* request("/api/persistence/chat/enqueue", input)
    if (queued.result !== null) return queued.result
    const completed = yield* request("/api/persistence/chat/get", {
      workspaceId: input.target.workspaceId,
      id: input.id,
      execution: input.execution,
    }).pipe(
      Effect.repeat({
        schedule: Schedule.spaced("250 millis"),
        while: (value) => value.result === null,
      }),
      Effect.timeoutOrElse({
        duration: "1 minute",
        orElse: () =>
          new CloudError({ operation: "chat", reason: "Unresolved" }),
      }),
    )
    if (completed.result === null)
      return yield* new CloudError({
        operation: "chat",
        reason: "InvalidResponse",
      })
    return completed.result
  })
})
