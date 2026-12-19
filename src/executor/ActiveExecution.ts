import { Context, Effect, Layer, Option, Scope } from "effect"
import { CurrentSession } from "../Session.ts"
import * as P from "./Protocol.ts"
import type { Authority } from "./TurnExecutor.ts"

export interface Binding {
  readonly execution: P.ExecutionRef
  readonly authority: Authority
}

export class ActiveExecution extends Context.Service<
  ActiveExecution,
  {
    readonly enter: (
      binding: Binding,
    ) => Effect.Effect<void, P.CloudError, Scope.Scope>
    readonly current: Effect.Effect<Binding, P.CloudError>
  }
>()("chad/executor/ActiveExecution") {}

export const layer = Layer.effect(
  ActiveExecution,
  Effect.gen(function* () {
    const bindings = new Map<string, Binding>()
    yield* Effect.addFinalizer(() => Effect.sync(() => bindings.clear()))
    return ActiveExecution.of({
      enter: Effect.fn("CloudExecutor.ActiveExecution.enter")(function* (
        binding: Binding,
      ) {
        if (bindings.has(binding.execution.sessionId)) {
          return yield* new P.CloudError({
            operation: "binding",
            reason: "WrongExecution",
          })
        }
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            bindings.set(binding.execution.sessionId, binding)
          }),
          () =>
            Effect.sync(() => {
              if (bindings.get(binding.execution.sessionId) === binding) {
                bindings.delete(binding.execution.sessionId)
              }
            }),
        )
      }),
      current: Effect.gen(function* () {
        const current = yield* Effect.serviceOption(CurrentSession)
        if (Option.isNone(current)) {
          return yield* new P.CloudError({
            operation: "binding",
            reason: "CapabilityUnavailable",
          })
        }
        const binding = bindings.get(current.value.session.id)
        if (binding === undefined) {
          return yield* new P.CloudError({
            operation: "binding",
            reason: "CapabilityUnavailable",
          })
        }
        const turn = yield* current.value.turn
        if (Option.isNone(turn) || turn.value.id !== binding.execution.turnId) {
          return yield* new P.CloudError({
            operation: "binding",
            reason: "WrongExecution",
          })
        }
        return binding
      }),
    })
  }),
)
