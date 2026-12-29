import { Command, Component } from "@effect/ui"
import { Effect, Layer } from "effect"
import { Workers } from "./client.ts"
import { Message, Operation } from "./panel-state.ts"
import { ListWorkers } from "./queries.ts"

/** Read the browser origin only in a command, never during pure rendering. */
export const ReadOrigin = Command.make("Workers.ReadOrigin", { args: {} }, () =>
  Effect.sync(() =>
    Message.ReceivedOrigin({ origin: globalThis.location?.origin ?? "" }),
  ),
)

/** Reconcile the authoritative registry after every mutation. */
export const RefreshWorkers = Command.make(
  "Workers.Refresh",
  { args: {} },
  () => ListWorkers.invalidate().pipe(Effect.as(Component.noop)),
)

/** Runs each explicit owner decision once, with no automatic mutation retries. */
export class RunWorkerOperation extends Command.Service<RunWorkerOperation>()(
  "chad-ui/RunWorkerOperation",
  {
    args: { operation: Operation },
    success: Message,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const workers = yield* Workers
      return ({ operation }) => {
        const run = Effect.gen(function* () {
          switch (operation._tag) {
            case "Review":
              return Message.ReceivedPair({
                pair: yield* workers.review(operation.code),
              })
            case "Approve": {
              const { _tag, ...input } = operation
              const pair = yield* workers.approve(input)
              yield* ListWorkers.invalidate()
              return Message.ReceivedPair({ pair })
            }
            case "Deny": {
              const { _tag, ...input } = operation
              return Message.ReceivedPair({ pair: yield* workers.deny(input) })
            }
            case "Drain": {
              const { _tag, ...input } = operation
              const machine = yield* workers.drain(input)
              yield* ListWorkers.invalidate()
              return Message.SavedMachine({
                notice: machine.draining
                  ? "Assignments drained. Current work is not cancelled or moved."
                  : "Assignments resumed. Fresh contact and reported readiness are still required.",
              })
            }
            case "Revoke": {
              yield* workers.revoke(operation.machineId)
              yield* ListWorkers.invalidate()
              return Message.SavedMachine({
                notice:
                  "Cloud access revoked. This cannot prove that a local process has stopped.",
              })
            }
          }
        })
        return run.pipe(
          Effect.catch((error) =>
            Effect.succeed(Message.Failed({ reason: error.reason })),
          ),
        )
      }
    }),
  ).pipe(Layer.provide(Workers.layer))
}
