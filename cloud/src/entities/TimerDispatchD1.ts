import { Clock, Effect, Layer, Option, Schema } from "effect"
import { sql } from "drizzle-orm"
import { Entity, Sharding } from "effect/cluster"
import { canonical, D1ExecutionStore, read } from "../execution/D1Store.ts"
import { cronAdmissionGuard } from "../execution/CronAdmissionD1.ts"
import { ExecutionError } from "../execution/Errors.ts"
import * as P from "../execution/Protocol.ts"
import { TimerAuthority } from "./TimerAuthority.ts"
import { Admit, Session } from "./SessionProtocol.ts"
import { TimerDispatch, Observation } from "./TimerDispatch.ts"
import { type Admitted, type Run, TimerError } from "./TimerProtocol.ts"
import { parseTimerId } from "../../../src/TimerIdentity.ts"
import { timerRequestPayload } from "./TimerPayload.ts"

export const layer = Layer.effect(
  TimerDispatch,
  Effect.gen(function* () {
    const store = yield* D1ExecutionStore
    const authority = yield* TimerAuthority
    const address = yield* Entity.CurrentAddress
    const available = yield* Effect.serviceOption(Sharding.Sharding)
    if (Option.isNone(available)) {
      return yield* Effect.die(new Error("Timer dispatch requires sharding"))
    }
    const clients = yield* Session.client.pipe(
      Effect.provideService(Sharding.Sharding, available.value),
    )
    const session = Effect.fnUntraced(function* (run: Run) {
      const machineId = yield* Schema.decodeUnknownEffect(P.MachineId)(
        run.machineId,
      )
      const threadId = yield* Schema.decodeUnknownEffect(P.ThreadId)(run.thread)
      return (yield* authority.resolveCanonical(machineId, threadId, {
        plugin: run.plugin,
        mention: run.mention,
      })).sessionId
    })
    const payloadFor = Effect.fnUntraced(function* (admitted: Admitted) {
      const identity = parseTimerId(String(address.entityId))
      if (
        identity === null ||
        identity.machineId !== admitted.run.machineId ||
        identity.plugin !== admitted.run.plugin
      )
        return yield* new TimerError({ reason: "Forbidden" })
      return timerRequestPayload(identity.name, admitted)
    })
    const cronAllowed = Effect.fnUntraced(function* (
      sessionId: P.SessionId,
      payload: typeof P.RequestPayload.Type,
    ) {
      if (payload._tag !== "Plugin" || payload.plugin !== "cron") return true
      const guard = yield* cronAdmissionGuard(
        yield* store.session(sessionId),
        payload,
      )
      if (guard === null) return true
      const result = yield* read(() =>
        store.db.get<{ allowed: number }>(
          sql`SELECT CASE WHEN ${guard} THEN 1 ELSE 0 END AS allowed`,
        ),
      )
      return result?.allowed === 1
    })
    const ready = Effect.fn("TimerDispatch.ready")(
      function* (admitted: Admitted) {
        const run = admitted.run
        const machineId = yield* Schema.decodeUnknownEffect(P.MachineId)(
          run.machineId,
        )
        const machine = yield* store.machine(machineId)
        if (
          machine.safe.revoked ||
          !machine.safe.capabilities.includes(run.plugin) ||
          !machine.safe.readyCapabilities.includes(run.plugin)
        )
          return false
        const sessionId = yield* session(run)
        return yield* cronAllowed(sessionId, yield* payloadFor(admitted))
      },
      Effect.catch((error) => {
        if (
          (error instanceof TimerError || error instanceof ExecutionError) &&
          (error.reason === "Forbidden" || error.reason === "NotFound")
        )
          return Effect.succeed(false)
        return Effect.fail(new TimerError({ reason: "DispatchUnavailable" }))
      }),
    )
    const reconcile = Effect.fn("TimerDispatch.reconcile")(
      function* (admitted: Admitted) {
        const run = admitted.run
        const requestKey = yield* Schema.decodeUnknownEffect(P.RequestKey)(
          run.key,
        )
        const payload = yield* payloadFor(admitted)
        let saved = yield* store
          .request(requestKey)
          .pipe(
            Effect.catchTag("ExecutionError", (error) =>
              error.reason === "NotFound"
                ? Effect.succeed(null)
                : Effect.fail(error),
            ),
          )
        if (saved === null) {
          const sessionId = yield* session(run)
          if (sessionId === null) {
            return yield* new TimerError({ reason: "DispatchUnavailable" })
          }
          if (!(yield* cronAllowed(sessionId, payload)))
            return Observation.make({ _tag: "Pending" })
          const turnId = yield* Schema.decodeUnknownEffect(P.TurnId)(run.key)
          yield* clients(sessionId).admit(
            new Admit({
              sessionId,
              expectedMachineId: P.MachineId.make(run.machineId),
              requestKey,
              turnId,
              payload,
              prompt: run.prompt,
            }),
          )
          saved = yield* store.request(requestKey)
        }
        const owner = yield* store.session(saved.work.sessionId)
        if (
          owner.machineId !== run.machineId ||
          owner.threadId !== run.thread ||
          canonical(saved.work.payload) !== canonical(payload)
        ) {
          return yield* new TimerError({ reason: "DispatchUnavailable" })
        }
        if (saved.state === "Finished" || saved.state === "Cancelled") {
          return Observation.make({
            _tag: "Finished",
            completedAt: yield* Clock.currentTimeMillis,
          })
        }
        return Observation.make({ _tag: "Pending" })
      },
      Effect.mapError(() => new TimerError({ reason: "DispatchUnavailable" })),
    )
    return TimerDispatch.of({ ready, reconcile })
  }),
)
