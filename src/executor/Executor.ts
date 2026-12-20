import { Context, Effect, Layer, Queue, Schedule, Semaphore } from "effect"
import { Client } from "./Client.ts"
import { Machine } from "./Machine.ts"
import * as P from "./Protocol.ts"
import { TurnExecutor } from "./TurnExecutor.ts"
import { Readiness } from "./Readiness.ts"
import * as Operation from "./Operation.ts"

type Active =
  | {
      readonly _tag: "Unresolved"
      readonly execution: P.ExecutionRef
    }
  | {
      readonly _tag: "Completing"
      readonly input: P.Complete
    }

export class Executor extends Context.Service<
  Executor,
  {
    readonly pass: Effect.Effect<void, P.CloudError>
    readonly run: Effect.Effect<never, P.CloudError>
    readonly wake: Effect.Effect<void>
  }
>()("chad/executor/Executor") {}

export const layer = Layer.effect(
  Executor,
  Effect.gen(function* () {
    const client = yield* Client
    const machine = yield* Machine
    const turns = yield* TurnExecutor
    const readiness = yield* Readiness
    const mutex = yield* Semaphore.make(1)
    const authorityMutex = yield* Semaphore.make(1)
    const pendingWake = yield* Queue.dropping<void>(1)
    const wake = Queue.offer(pendingWake, undefined).pipe(Effect.asVoid)
    let connected = false
    let after: string | null = null
    let active: Active | undefined
    let pendingClaim: P.Claim | undefined
    let recovered: Array<P.Recovered> = []
    let reported: string | undefined
    const envelope: P.Connect = {
      protocolVersion: 1,
      machine: machine.identity,
      operationId: `connect/${machine.identity.incarnationId}`,
    }
    const sameMachine = (other: P.MachineIdentity) =>
      other.machineId === machine.identity.machineId &&
      other.incarnationId === machine.identity.incarnationId
    const retry = <A>(effect: Effect.Effect<A, P.CloudError>) =>
      effect.pipe(
        Effect.retry({
          while: (error) => error.reason === "Transport",
          times: 2,
          schedule: Schedule.exponential("100 millis"),
        }),
      )
    const heartbeat = Effect.fn("CloudExecutor.heartbeat")(function* () {
      const response = yield* client.heartbeat(envelope)
      if (!sameMachine(response.machine)) {
        return yield* new P.CloudError({
          operation: "heartbeat",
          reason: "WrongExecution",
        })
      }
      const capabilities = [...new Set(yield* readiness.current)].sort()
      const key = JSON.stringify(capabilities)
      if (reported !== key) {
        const result = yield* client.reportCapabilities({
          ...machine.identity,
          capabilities,
        })
        if (
          result.machineId !== machine.identity.machineId ||
          result.incarnationId !== machine.identity.incarnationId ||
          result.revoked
        ) {
          return yield* new P.CloudError({
            operation: "capabilities",
            reason: "WrongExecution",
          })
        }
        reported = key
      }
    }, authorityMutex.withPermits(1))
    const complete = Effect.fn("CloudExecutor.complete")(function* (
      input: P.Complete,
    ) {
      const completed = yield* retry(client.complete(input))
      if (JSON.stringify(completed.outcome) !== JSON.stringify(input.outcome)) {
        return yield* new P.CloudError({
          operation: "complete",
          reason: "InvalidResponse",
        })
      }
      active = undefined
    })
    const pass = Effect.gen(function* () {
      if (!connected) {
        reported = undefined
        const response = yield* retry(client.connect(envelope))
        if (!sameMachine(response.machine)) {
          return yield* new P.CloudError({
            operation: "connect",
            reason: "WrongExecution",
          })
        }
        yield* heartbeat()
        if (
          active === undefined &&
          pendingClaim === undefined &&
          recovered.length === 0
        ) {
          const reconciled = yield* retry(
            client.reconcile({
              ...envelope,
              operationId: `reconcile/${machine.identity.incarnationId}`,
              previousIncarnationId: machine.previousIncarnationId,
              predecessor: machine.predecessor,
            }),
          )
          if (reconciled._tag === "Unresolved") {
            return yield* new P.CloudError({
              operation: "reconcile",
              reason: "Unresolved",
            })
          }
          recovered = [...reconciled.recovered]
        }
        connected = true
      }
      yield* heartbeat()
      if (active?._tag === "Completing") {
        return yield* complete(active.input)
      }
      if (active !== undefined) {
        return yield* new P.CloudError({
          operation: "attempt",
          reason: "Unresolved",
        })
      }
      let work: P.Work
      if (pendingClaim !== undefined) {
        work = {
          requests: [
            {
              sessionId: pendingClaim.sessionId,
              requestKey: pendingClaim.requestKey,
            },
          ],
          next: after,
        }
      } else if (recovered.length > 0) {
        work = {
          requests: recovered.map(({ execution }) => ({
            sessionId: execution.sessionId,
            requestKey: execution.requestKey,
          })),
          next: after,
        }
      } else {
        work = yield* client.work(machine.identity, after)
      }
      for (const request of work.requests) {
        yield* heartbeat()
        const restored = recovered.find(
          ({ execution }) =>
            execution.sessionId === request.sessionId &&
            execution.requestKey === request.requestKey,
        )
        let claimed: P.Claimed
        if (restored === undefined) {
          pendingClaim ??= {
            ...envelope,
            ...request,
            operationId: Operation.id(
              "claim",
              machine.identity.incarnationId,
              request.sessionId,
              request.requestKey,
            ),
          }
          claimed = yield* retry(client.claim(pendingClaim))
        } else {
          claimed = { _tag: "Granted", ...restored }
        }
        if (claimed._tag === "AlreadyFinished") {
          pendingClaim = undefined
          continue
        }
        const execution = claimed.execution
        if (
          !sameMachine(execution.machine) ||
          execution.sessionId !== request.sessionId ||
          execution.requestKey !== request.requestKey
        ) {
          return yield* new P.CloudError({
            operation: "claim",
            reason: "WrongExecution",
          })
        }
        active = { _tag: "Unresolved", execution }
        pendingClaim = undefined
        recovered = recovered.filter(
          (pending) => pending.execution.attemptId !== execution.attemptId,
        )
        let sequence = claimed.snapshot.committedThrough
        let controlAfter: string | null = null
        const checkpointMutex = yield* Semaphore.make(1)
        const checkpoint = Effect.fnUntraced(function* (event: P.Event) {
          if (new TextEncoder().encode(JSON.stringify(event)).length > 524288) {
            return yield* new P.CloudError({
              operation: "checkpoint",
              reason: "InvalidInput",
            })
          }
          const next = sequence + 1
          const committed = yield* retry(
            client.checkpoint({
              protocolVersion: 1,
              execution,
              operationId: Operation.id(
                "checkpoint",
                execution.attemptId,
                next,
              ),
              firstSequence: next,
              events: [event],
            }),
          )
          if (committed.committedThrough !== next) {
            return yield* new P.CloudError({
              operation: "checkpoint",
              reason: "InvalidResponse",
            })
          }
          sequence = next
        }, checkpointMutex.withPermits(1))
        const outcome = yield* turns
          .run(execution, claimed.snapshot, {
            beforeAction: heartbeat(),
            checkpoint,
            controls: Effect.suspend(() =>
              client.controls({
                execution,
                after: controlAfter,
                limit: 20,
              }),
            ).pipe(
              Effect.tap((page) =>
                Effect.sync(() => {
                  controlAfter = page.next
                }),
              ),
              Effect.tap((page) =>
                Effect.forEach(page.controls, (control) =>
                  JSON.stringify(control.execution) ===
                  JSON.stringify(execution)
                    ? Effect.void
                    : Effect.fail(
                        new P.CloudError({
                          operation: "controls",
                          reason: "WrongExecution",
                        }),
                      ),
                ),
              ),
            ),
            acknowledge: (operationId) =>
              retry(
                client.acknowledge({
                  execution,
                  operationId,
                }),
              ),
          })
          .pipe(
            Effect.raceFirst(
              heartbeat().pipe(
                Effect.repeat(Schedule.spaced("10 seconds")),
                Effect.andThen(Effect.never),
              ),
            ),
            Effect.mapError((error) =>
              error._tag === "CloudExecutorError"
                ? error
                : new P.CloudError({
                    operation: "turn",
                    reason: "LocalExecution",
                  }),
            ),
          )
        const input: P.Complete = {
          protocolVersion: 1,
          execution,
          operationId: Operation.id("complete", execution.attemptId),
          committedThrough: sequence,
          outcome,
        }
        active = { _tag: "Completing", input }
        yield* complete(input)
      }
      after = work.next
    }).pipe(
      Effect.onError(() =>
        Effect.sync(() => {
          connected = false
        }),
      ),
      mutex.withPermits(1),
    )
    let lastFailure: string | undefined
    const run = pass.pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          lastFailure = undefined
        }),
      ),
      Effect.catchIf(
        (error) =>
          error.reason === "Transport" ||
          error.reason === "Unresolved" ||
          (error.reason === "Rejected" &&
            error.status !== undefined &&
            (error.status === 429 || error.status >= 500)),
        Effect.fnUntraced(function* (error) {
          const key = `${error.reason}/${error.operation}/${error.status ?? ""}`
          if (key === lastFailure) return
          lastFailure = key
          yield* Effect.logWarning("Cloud execution is paused", {
            reason: error.reason,
            operation: error.operation,
            status: error.status,
          })
        }),
      ),
      Effect.andThen(
        Queue.take(pendingWake).pipe(
          Effect.timeoutOption("2 seconds"),
          Effect.asVoid,
        ),
      ),
      Effect.forever,
    )
    return Executor.of({ pass, run, wake })
  }),
)
