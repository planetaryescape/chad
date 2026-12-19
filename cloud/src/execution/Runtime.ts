import { Clock, Effect, Layer } from "effect"
import { AttemptId } from "./Protocol.js"
import { ExecutionRuntime } from "./Services.js"

export const executionRuntimeLive = Layer.succeed(ExecutionRuntime, {
  now: Clock.currentTimeMillis,
  nextAttemptId: Effect.sync(() => AttemptId.make(crypto.randomUUID())),
})
