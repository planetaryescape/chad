import { randomUUID } from "node:crypto"
import { Effect, Option, Schedule, Schema } from "effect"
import { ChatThread } from "effect/chat"
import { CurrentSession, type Outcome as NativeOutcome } from "../Session.ts"
import type { Turns } from "../Turns.ts"
import type { Config } from "./Config.ts"
import { CloudError } from "./Protocol.ts"
import * as RemoteHttp from "./RemoteHttp.ts"
import * as W from "./Wire.ts"

export const Address = Schema.Struct({
  workspaceId: W.Id,
  connectionId: W.Id,
  threadId: W.Id,
  actorId: W.Id,
})
export const Session = Schema.Struct({
  sessionId: W.Id,
  threadId: W.Id,
  machineId: W.Id,
  revision: W.Sequence,
  ended: Schema.Boolean,
  successorId: Schema.NullOr(W.Id),
})
export const Operation = Schema.Struct({
  ...Address.fields,
  plugin: W.Id,
  operationId: W.Id,
})
export const Admission = Schema.Struct({
  ...Operation.fields,
  prompt: Schema.String.check(Schema.isMaxLength(16384)),
  label: Schema.String.check(Schema.isMaxLength(16384)),
  mention: Schema.optionalKey(W.Id),
})
export const Result = Schema.Struct({
  state: Schema.Literals(["Pending", "Running", "Finished", "Cancelled"]),
  outcome: Schema.NullOr(W.Outcome),
})

const retry = <A>(effect: Effect.Effect<A, CloudError>) =>
  effect.pipe(
    Effect.retry({
      times: 3,
      schedule: Schedule.exponential("100 millis"),
      while: (error) =>
        error.reason === "Transport" ||
        (error.reason === "Rejected" &&
          error.status !== undefined &&
          (error.status === 429 || error.status >= 500)),
    }),
  )

export const client = Effect.fn("CloudExecutor.PluginTurns.client")(function* (
  config: Config,
) {
  const request = yield* RemoteHttp.make(config)
  return {
    resolve: (input: typeof Address.Type) =>
      retry(request("/api/connections/resolve", input, Session)),
    admit: (input: typeof Admission.Type) =>
      retry(request("/api/connections/turns/admit", input, W.Request)),
    outcome: (input: typeof Operation.Type) =>
      retry(request("/api/connections/turns/outcome", input, Result)),
  }
})

const outcomeOf = Effect.fnUntraced(function* (
  result: typeof Result.Type,
): Effect.fn.Return<NativeOutcome, CloudError> {
  const outcome = result.outcome
  if (result.state === "Cancelled" && outcome === null)
    return { _tag: "Stopped" }
  if (outcome === null)
    return yield* new CloudError({
      operation: "plugin-turns/outcome",
      reason: "InvalidResponse",
    })
  if (outcome._tag === "Stopped") return { _tag: "Stopped" }
  if (outcome._tag === "Failed")
    return {
      _tag: "Failed",
      reason: { _tag: "Internal", message: outcome.reason },
    }
  const value = yield* Schema.decodeUnknownEffect(
    Schema.Struct({ summary: Schema.String }),
  )(outcome.result).pipe(
    Effect.mapError(
      () =>
        new CloudError({
          operation: "plugin-turns/outcome",
          reason: "InvalidResponse",
        }),
    ),
  )
  return { _tag: "Answered", text: value.summary }
})

export const make = Effect.fn("CloudExecutor.PluginTurns.make")(function* (
  config: Config,
  options: {
    readonly workspaceId: string
    readonly plugin: string
    readonly address: (thread: ChatThread.ChatThread) => Effect.Effect<
      {
        readonly connectionId: string
        readonly threadId: string
        readonly actorId: string
      },
      CloudError
    >
  },
) {
  const remote = yield* client(config)
  const identify = Effect.fnUntraced(function* (thread: ChatThread.ChatThread) {
    const address = yield* options.address(thread)
    return yield* Schema.decodeEffect(Address)({
      ...address,
      workspaceId: options.workspaceId,
    }).pipe(
      Effect.mapError(
        () =>
          new CloudError({
            operation: "plugin-turns/address",
            reason: "InvalidInput",
          }),
      ),
    )
  })
  const submit = Effect.fnUntraced(function* (
    input: Parameters<Turns["Service"]["start"]>[0],
  ) {
    const address = yield* identify(input.thread)
    const operation = yield* Schema.decodeEffect(Operation)({
      ...address,
      plugin: options.plugin,
      operationId: randomUUID(),
    }).pipe(
      Effect.mapError(
        () =>
          new CloudError({
            operation: "plugin-turns/admit",
            reason: "InvalidInput",
          }),
      ),
    )
    const command = yield* Schema.decodeEffect(Admission)({
      ...operation,
      prompt: input.prompt,
      label: input.label,
      ...(input.mention === undefined ? {} : { mention: input.mention }),
    }).pipe(
      Effect.mapError(
        () =>
          new CloudError({
            operation: "plugin-turns/admit",
            reason: "InvalidInput",
          }),
      ),
    )
    const admitted = yield* remote.admit(command)
    if (
      admitted.payload._tag !== "Plugin" ||
      admitted.payload.plugin !== options.plugin
    ) {
      return yield* new CloudError({
        operation: "plugin-turns/admit",
        reason: "WrongExecution",
      })
    }
    return operation
  })
  const start = Effect.fn("CloudExecutor.PluginTurns.start")(function* (
    input: Parameters<Turns["Service"]["start"]>[0],
  ) {
    const current = yield* Effect.serviceOption(CurrentSession)
    if (Option.isSome(current)) {
      const running = yield* current.value.turn
      if (
        Option.isSome(running) &&
        ChatThread.toString(current.value.session.thread) ===
          ChatThread.toString(input.thread)
      ) {
        return yield* new CloudError({
          operation: "plugin-turns/start",
          reason: "CapabilityUnavailable",
        })
      }
    }
    const operation = yield* submit(input)
    const result = yield* remote.outcome(operation).pipe(
      Effect.repeat({
        schedule: Schedule.spaced("1 second"),
        while: (value) =>
          value.state === "Pending" || value.state === "Running",
      }),
    )
    return yield* outcomeOf(result)
  }, Effect.orDie)
  const queue = Effect.fn("CloudExecutor.PluginTurns.queue")(function* (
    input: Parameters<Turns["Service"]["queue"]>[0],
  ) {
    if (input.timer !== undefined) {
      return yield* new CloudError({
        operation: "plugin-turns/queue",
        reason: "CapabilityUnavailable",
      })
    }
    yield* submit(input)
  }, Effect.orDie)
  const resolve = Effect.fnUntraced(function* (thread: ChatThread.ChatThread) {
    const session = yield* remote.resolve(yield* identify(thread))
    if (session.machineId !== config.machineId || session.ended) {
      return yield* new CloudError({
        operation: "plugin-turns/resolve",
        reason: "WrongExecution",
      })
    }
    return session
  })
  return { start, queue, resolve }
})
