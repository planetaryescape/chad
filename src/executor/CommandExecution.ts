import { Effect, Match, Option, Schema } from "effect"
import * as Messages from "../Messages.ts"
import * as ModelSpec from "../ModelSpec.ts"
import * as P from "./Protocol.ts"
import { TurnError, TurnExecutor, type Authority } from "./TurnExecutor.ts"
import * as W from "./Wire.ts"

/** Runs reserved commands without preparing an agent, session history or plugin turn. */
export const make = (options: {
  readonly fallback: TurnExecutor["Service"]
  readonly status: Effect.Effect<string>
  readonly safe: (
    to: "on" | "off" | undefined,
    verify: Effect.Effect<boolean>,
  ) => Effect.Effect<string>
  readonly authorize: (
    execution: P.ExecutionRef,
  ) => Effect.Effect<void, P.CloudError>
  readonly model: (
    request: typeof W.ModelSettings.Type,
    verify: Effect.Effect<boolean>,
  ) => Effect.Effect<string>
  readonly mention: (
    execution: P.ExecutionRef,
  ) => Effect.Effect<string, P.CloudError>
  readonly redact: (text: string) => string
}): TurnExecutor["Service"] => {
  const stopped = Effect.fnUntraced(function* (
    execution: P.ExecutionRef,
    authority: Authority,
  ) {
    const seen = new Set<string>()
    let stop = false
    for (;;) {
      const page = yield* authority.controls
      for (const item of page.controls) {
        if (
          item.execution.attemptId !== execution.attemptId ||
          item.execution.sessionId !== execution.sessionId ||
          item.execution.requestKey !== execution.requestKey ||
          item.execution.turnId !== execution.turnId ||
          item.execution.machine.machineId !== execution.machine.machineId ||
          item.execution.machine.incarnationId !==
            execution.machine.incarnationId
        )
          return yield* new P.CloudError({
            operation: "command-controls",
            reason: "WrongExecution",
          })
        if (item.control._tag !== "Stop")
          return yield* new TurnError({ reason: "InvalidHistory" })
        stop = true
        if (!item.acknowledged) yield* authority.acknowledge(item.operationId)
      }
      if (page.next === null) return stop
      if (seen.has(page.next))
        return yield* new P.CloudError({
          operation: "command-controls",
          reason: "InvalidResponse",
        })
      seen.add(page.next)
    }
  })
  return TurnExecutor.of({
    run: Effect.fn("CloudExecutor.CommandExecution.run")(
      function* (execution, snapshot, authority) {
        const payload = Schema.decodeUnknownOption(
          Schema.Struct({ _tag: Schema.String }),
        )(snapshot.payload)
        if (Option.isNone(payload) || payload.value._tag !== "Command")
          return yield* options.fallback.run(execution, snapshot, authority)
        const command = yield* Schema.decodeUnknownEffect(W.Command, {
          onExcessProperty: "error",
        })(snapshot.payload).pipe(
          Effect.mapError(() => new TurnError({ reason: "InvalidHistory" })),
        )
        yield* authority.beforeAction
        if (yield* stopped(execution, authority)) return { _tag: "Stopped" }
        yield* options.authorize(execution)
        const text = yield* Match.value(command.command).pipe(
          Match.when("status", () => options.status),
          Match.when("safe", () =>
            options.safe(
              command.to,
              options.authorize(execution).pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              ),
            ),
          ),
          Match.when("model", () => {
            const request = command.model ?? {}
            if (snapshot.resumed && !ModelSpec.isShow(request))
              return Effect.succeed(Messages.cloudModelInterrupted)
            return options.model(
              request,
              options.authorize(execution).pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              ),
            )
          }),
          Match.when("mention", () => options.mention(execution)),
          Match.exhaustive,
        )
        yield* authority.beforeAction
        if (yield* stopped(execution, authority)) return { _tag: "Stopped" }
        yield* options.authorize(execution)
        return {
          _tag: "Answered",
          summary: Match.value(command.command).pipe(
            Match.when("status", () =>
              Messages.cloudCommandStatus(options.redact(text)),
            ),
            Match.when("safe", () =>
              Messages.cloudCommandText(options.redact(text), "safe"),
            ),
            Match.when("model", () =>
              Messages.cloudCommandText(options.redact(text), "model"),
            ),
            Match.when("mention", () =>
              Messages.cloudCommandText(options.redact(text), "mention"),
            ),
            Match.exhaustive,
          ),
        }
      },
    ),
  })
}
