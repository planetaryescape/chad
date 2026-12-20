import { Clock, Effect } from "effect"
import * as Messages from "../Messages.ts"

export const measure = Effect.fnUntraced(function* <A, E, R>(
  operation: string,
  effect: Effect.Effect<A, E, R>,
) {
  const started = yield* Clock.currentTimeNanos
  return yield* effect.pipe(
    Effect.onExit((exit) =>
      Effect.gen(function* () {
        const ended = yield* Clock.currentTimeNanos
        const details = {
          operation,
          durationMs: Number(ended - started) / 1_000_000,
          outcome: exit._tag,
        }
        if (
          operation === "/api/connections/ingest" ||
          operation === "/api/execution/claim" ||
          operation === "/api/execution/snapshot"
        ) {
          yield* Effect.logInfo(Messages.cloudRequestTiming, details)
        } else {
          yield* Effect.logDebug(Messages.cloudRequestTiming, details)
        }
      }),
    ),
  )
})
