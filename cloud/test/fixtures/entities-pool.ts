import * as Cluster from "@alchemy.run/effect-cluster/Entity"
import { DurableObjectPool } from "@alchemy.run/effect-cluster/Cloudflare"
import { poolWorker } from "@alchemy.run/effect-cluster/Cloudflare/PoolWorker"
import { InstanceStorage } from "@alchemy.run/effect-cluster/Host"
import { Effect, Layer, Option, Schema } from "effect"
import { Entity, Sharding } from "effect/cluster"
import { handlers, TimerEntity } from "../../src/entities/Timer.ts"
import {
  Observation,
  TimerCheckpoint,
  TimerDispatch,
} from "../../src/entities/TimerDispatch.ts"
import { TimerError } from "../../src/entities/TimerProtocol.ts"
import { Dispatch, DispatchState } from "./entities-dispatch-protocol.ts"
import { SessionLive } from "../../src/entities/Infrastructure.ts"
import {
  DirectoryEntity,
  handlers as directoryHandlers,
} from "../../src/entities/Directory.ts"
import { layer as timerImportLayer } from "../../src/entities/TimerImportD1.ts"
import { D1Binding } from "../../src/storage/D1.ts"

export const Default = DurableObjectPool("EntitiesProof")

export class DispatchEntity extends Cluster.Entity<DispatchEntity>()(
  Dispatch,
) {}

export const DispatchLive = DispatchEntity.make(
  { main: import.meta.url, handler: "DispatchLive" },
  Effect.succeed(
    Effect.gen(function* () {
      const available = yield* Effect.serviceOption(InstanceStorage)
      if (Option.isNone(available)) {
        return yield* Effect.die(new Error("Dispatch proof requires storage"))
      }
      const storage = available.value
      const read = Effect.gen(function* () {
        const saved = yield* storage.get<unknown>("dispatch")
        return yield* Schema.decodeUnknownEffect(DispatchState)(
          saved ?? { runs: [], finished: {}, ready: true },
        ).pipe(Effect.orDie)
      })
      return Dispatch.of({
        ready: () => read.pipe(Effect.map((state) => state.ready)),
        setReady: ({ payload }) =>
          read.pipe(
            Effect.flatMap((state) =>
              storage.put("dispatch", { ...state, ready: payload.value }),
            ),
          ),
        inspect: () => read,
        finish: ({ payload }) =>
          read.pipe(
            Effect.flatMap((state) =>
              storage.put("dispatch", {
                ...state,
                finished: {
                  ...state.finished,
                  [payload.key]: payload.completedAt,
                },
              }),
            ),
          ),
        reconcile: ({ payload }) =>
          Effect.gen(function* () {
            const state = yield* read
            const completedAt = state.finished[payload.key]
            if (completedAt !== undefined) {
              return Observation.make({ _tag: "Finished", completedAt })
            }
            if (!state.runs.some((run) => run.key === payload.key)) {
              yield* storage.put("dispatch", {
                ...state,
                runs: [...state.runs, payload],
              })
            }
            return Observation.make({ _tag: "Pending" })
          }),
      })
    }),
  ).pipe(Effect.provide(Default)),
)

const support = Layer.effect(
  TimerDispatch,
  Effect.gen(function* () {
    const available = yield* Effect.serviceOption(Sharding.Sharding)
    if (Option.isNone(available)) {
      return yield* Effect.die(new Error("Dispatch proof requires sharding"))
    }
    const clients = yield* Dispatch.client.pipe(
      Effect.provideService(Sharding.Sharding, available.value),
    )
    const address = yield* Entity.CurrentAddress
    const target = clients(address.entityId)
    return TimerDispatch.of({
      ready: () =>
        target
          .ready()
          .pipe(
            Effect.mapError(
              () => new TimerError({ reason: "DispatchUnavailable" }),
            ),
          ),
      reconcile: (admitted) =>
        target
          .reconcile(admitted.run)
          .pipe(
            Effect.mapError(
              () => new TimerError({ reason: "DispatchUnavailable" }),
            ),
          ),
    })
  }),
)

const checkpoints = Layer.effect(
  TimerCheckpoint,
  Effect.gen(function* () {
    const available = yield* Effect.serviceOption(InstanceStorage)
    if (Option.isNone(available)) {
      return yield* Effect.die(new Error("Checkpoint proof requires storage"))
    }
    const storage = available.value
    return TimerCheckpoint.of({
      reached: (name) =>
        Effect.gen(function* () {
          if ((yield* storage.get<unknown>("entities/fault")) !== name) return
          yield* storage.delete("entities/fault")
          yield* storage.put("entities/reached", name)
          yield* Effect.never
        }),
    })
  }),
)

export const TimerLive = TimerEntity.make(
  { main: import.meta.url, handler: "TimerLive", concurrency: 1 },
  Effect.succeed(
    handlers.pipe(
      Effect.provide(support),
      Effect.provide(checkpoints),
      Effect.provide(
        timerImportLayer.pipe(
          Layer.provide(
            Layer.effect(
              D1Binding,
              Effect.promise(
                async () => (await import("cloudflare:workers")).env.DB,
              ),
            ),
          ),
        ),
      ),
    ),
  ).pipe(Effect.provide(Default)),
)

export const DirectoryLive = DirectoryEntity.make(
  { main: import.meta.url, handler: "DirectoryLive", concurrency: 1 },
  Effect.succeed(directoryHandlers.pipe(Effect.provide(checkpoints))).pipe(
    Effect.provide(Default),
  ),
)

export default poolWorker("EntitiesProofPool", undefined, [
  { name: TimerEntity.LogicalId, value: TimerLive },
  { name: DispatchEntity.LogicalId, value: DispatchLive },
  { name: "CloudSession", value: SessionLive },
  { name: "CloudTimerDirectory", value: DirectoryLive },
])
