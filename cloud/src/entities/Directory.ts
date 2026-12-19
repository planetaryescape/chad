import * as Cluster from "@alchemy.run/effect-cluster/Entity"
import { InstanceStorage } from "@alchemy.run/effect-cluster/Host"
import { Effect, Option, Schema } from "effect"
import { Sharding } from "effect/cluster"
import { Directory, TimerId } from "./DirectoryProtocol.ts"
import { Timer, TimerError } from "./TimerProtocol.ts"
import { TimerCheckpoint, type TimerCheckpointName } from "./TimerDispatch.ts"
import { fingerprint } from "./CommandIdentity.ts"
import { parseTimerId } from "../../../src/TimerIdentity.ts"

export class DirectoryEntity extends Cluster.Entity<DirectoryEntity>()(
  Directory,
) {}

const classify = <A, R>(effect: Effect.Effect<A, unknown, R>) =>
  effect.pipe(
    Effect.catch((error) =>
      error instanceof TimerError ? Effect.fail(error) : Effect.die(error),
    ),
  )

export const handlers = Effect.gen(function* () {
  const available = yield* Effect.serviceOption(InstanceStorage)
  const sharding = yield* Effect.serviceOption(Sharding.Sharding)
  if (Option.isNone(available) || Option.isNone(sharding)) {
    return yield* Effect.die(
      new Error("Timer directory requires object storage and sharding"),
    )
  }
  const storage = available.value
  const observer = yield* Effect.serviceOption(TimerCheckpoint)
  const checkpoint = (name: TimerCheckpointName) =>
    Option.isSome(observer) ? observer.value.reached(name) : Effect.void
  const clients = yield* Timer.client.pipe(
    Effect.provideService(Sharding.Sharding, sharding.value),
  )
  const remember = (timerId: string) =>
    storage.put(`timer/member/${fingerprint(timerId)}`, timerId)
  const authorizeMachine = (timerId: string, machineId: string | undefined) =>
    machineId === undefined || parseTimerId(timerId)?.machineId === machineId
      ? Effect.void
      : Effect.fail(new TimerError({ reason: "Forbidden" }))
  return Directory.of({
    seed: ({ payload }) =>
      classify(
        Effect.gen(function* () {
          yield* remember(payload.timerId)
          yield* checkpoint("DirectoryWritten")
          const revision = yield* clients(payload.timerId).seed(payload.command)
          yield* checkpoint("DirectoryForwarded")
          return revision
        }),
      ),
    save: ({ payload }) =>
      classify(
        Effect.gen(function* () {
          yield* authorizeMachine(
            payload.timerId,
            payload.command.authorizedMachineId,
          )
          yield* remember(payload.timerId)
          yield* checkpoint("DirectoryWritten")
          const result = yield* clients(payload.timerId).save(payload.command)
          yield* checkpoint("DirectoryForwarded")
          return result
        }),
      ),
    cancel: ({ payload }) =>
      classify(
        authorizeMachine(
          payload.timerId,
          payload.command.authorizedMachineId,
        ).pipe(
          Effect.andThen(clients(payload.timerId).cancel(payload.command)),
        ),
      ),
    queue: ({ payload }) =>
      classify(
        Effect.gen(function* () {
          yield* authorizeMachine(
            payload.timerId,
            payload.command.authorizedMachineId,
          )
          yield* remember(payload.timerId)
          yield* checkpoint("DirectoryWritten")
          yield* clients(payload.timerId).queue(payload.command)
          yield* checkpoint("DirectoryForwarded")
        }),
      ),
    list: ({ payload }) =>
      classify(
        Effect.gen(function* () {
          const page = yield* storage.list<unknown>({
            prefix: "timer/member/",
            ...(payload.after === null ? {} : { startAfter: payload.after }),
            limit: payload.limit,
          })
          const timers = yield* Effect.forEach(
            [...page.values()],
            Effect.fnUntraced(function* (value) {
              const timerId = yield* Schema.decodeUnknownEffect(TimerId)(
                value,
              ).pipe(
                Effect.mapError(
                  () => new TimerError({ reason: "CorruptState" }),
                ),
              )
              const state = yield* clients(timerId).inspect()
              return { timerId, state }
            }),
            { concurrency: 4 },
          )
          const keys = [...page.keys()]
          return {
            timers: timers.filter(({ timerId, state }) => {
              if (
                payload.machineId !== undefined &&
                (parseTimerId(timerId)?.machineId !== payload.machineId ||
                  state.ownerMachineId !== payload.machineId ||
                  (state.desired !== null &&
                    state.desired.run.machineId !== payload.machineId) ||
                  (state.active !== null &&
                    state.active.run.machineId !== payload.machineId) ||
                  state.queued.some(
                    (entry) => entry.run.machineId !== payload.machineId,
                  ))
              )
                return false
              return (
                state.desired !== null ||
                state.active !== null ||
                state.queued.length > 0
              )
            }),
            next:
              page.size === payload.limit
                ? (keys[keys.length - 1] ?? null)
                : null,
          }
        }),
      ),
  })
})
