import * as Cluster from "@alchemy.run/effect-cluster/Entity"
import { InstanceStorage } from "@alchemy.run/effect-cluster/Host"
import { Clock, Cron, Effect, Option, PrimaryKey, Result, Schema } from "effect"
import { Entity, Sharding } from "effect/cluster"
import {
  TimerCheckpoint,
  type TimerCheckpointName,
  TimerDispatch,
} from "./TimerDispatch.ts"
import {
  Cancel,
  Definition,
  initial,
  occurrenceKey,
  Queue,
  Save,
  Seed,
  State,
  Timer,
  TimerError,
  Wake,
} from "./TimerProtocol.ts"
import { TimerImport } from "./TimerImportD1.ts"
import { parseTimerId } from "../../../src/TimerIdentity.ts"

export class TimerEntity extends Cluster.Entity<TimerEntity>()(Timer) {}

export const handlers = Effect.gen(function* () {
  const available = yield* Effect.serviceOption(InstanceStorage)
  if (Option.isNone(available)) {
    return yield* Effect.die(
      new Error("CloudTimer requires per-instance durable storage"),
    )
  }
  const storage = available.value
  const dispatch = yield* Effect.serviceOption(TimerDispatch)
  if (Option.isNone(dispatch)) {
    return yield* Effect.die(new Error("CloudTimer requires TimerDispatch"))
  }
  const support = dispatch.value
  const importSupport = yield* Effect.serviceOption(TimerImport)
  const observer = yield* Effect.serviceOption(TimerCheckpoint)
  const checkpoint = (name: TimerCheckpointName) =>
    Option.isSome(observer) ? observer.value.reached(name) : Effect.void
  const address = yield* Entity.CurrentAddress
  const sharding = yield* Effect.serviceOption(Sharding.Sharding)
  if (Option.isNone(sharding)) {
    return yield* Effect.die(new Error("CloudTimer requires Cluster sharding"))
  }
  const clients = yield* Timer.client.pipe(
    Effect.provideService(Sharding.Sharding, sharding.value),
  )
  const self = clients(address.entityId)

  const read = Effect.fnUntraced(function* () {
    const saved = yield* storage.get<unknown>("timer/state")
    if (saved === undefined) return initial
    return yield* Schema.decodeUnknownEffect(State)(saved).pipe(
      Effect.mapError(() => new TimerError({ reason: "CorruptState" })),
    )
  })
  const write = (state: State) => storage.put("timer/state", state)
  const capacity = (state: State) =>
    new TextEncoder().encode(JSON.stringify(state)).length <= 48000
      ? Effect.void
      : Effect.fail(new TimerError({ reason: "QueueFull" }))
  const authorize = (
    machineId: string | undefined,
    state: State,
    target: string | null,
    plugin?: string,
  ) => {
    const identity = parseTimerId(String(address.entityId))
    if (
      identity !== null &&
      ((target !== null && identity.machineId !== target) ||
        (plugin !== undefined && identity.plugin !== plugin))
    )
      return Effect.fail(new TimerError({ reason: "Forbidden" }))
    if (machineId === undefined) return Effect.void
    if (
      identity === null ||
      identity.machineId !== machineId ||
      (plugin !== undefined && identity.plugin !== plugin)
    ) {
      return Effect.fail(new TimerError({ reason: "Forbidden" }))
    }
    if (target !== null && target !== machineId) {
      return Effect.fail(new TimerError({ reason: "Forbidden" }))
    }
    if (state.ownerMachineId === machineId) return Effect.void
    if (state.ownerMachineId === null && target === machineId)
      return Effect.void
    return Effect.fail(new TimerError({ reason: "Forbidden" }))
  }
  const arm = Effect.fnUntraced(function* (state: State) {
    if (state.wakeAt === null) return
    yield* self
      .wake(new Wake({ generation: state.generation, at: state.wakeAt }), {
        discard: true,
      })
      .pipe(Effect.orDie)
    yield* checkpoint("WakeArmed")
  })
  const nextCron = Effect.fnUntraced(function* (
    definition: Definition,
    after: number,
  ) {
    if (definition.recurrence === null) return null
    const parsed = Cron.parse(
      definition.recurrence.cron,
      definition.recurrence.timezone,
    )
    if (Result.isFailure(parsed)) {
      return yield* new TimerError({ reason: "InvalidSchedule" })
    }
    return yield* Effect.try({
      try: () => Cron.next(parsed.success, after).getTime(),
      catch: () => new TimerError({ reason: "InvalidSchedule" }),
    })
  })

  const Receipt = Schema.Struct({
    fingerprint: Schema.String,
    revision: Schema.Int,
  })
  const receipt = Effect.fnUntraced(function* (
    key: string,
    command: Save | Cancel | Queue | Seed,
  ) {
    const saved = yield* storage.get<unknown>(key)
    if (saved === undefined) return undefined
    const parsed = yield* Schema.decodeUnknownEffect(Receipt)(saved).pipe(
      Effect.mapError(() => new TimerError({ reason: "CorruptState" })),
    )
    if (parsed.fingerprint !== command[PrimaryKey.symbol]()) {
      return yield* new TimerError({ reason: "OperationConflict" })
    }
    return parsed.revision
  })
  const SeedState = Schema.Struct({
    command: Seed,
    activated: Schema.Boolean,
  })
  const seedState = Effect.fnUntraced(function* () {
    const value = yield* storage.get<unknown>("timer/import")
    if (value === undefined || value === null) return null
    return yield* Schema.decodeUnknownEffect(SeedState)(value).pipe(
      Effect.mapError(() => new TimerError({ reason: "CorruptState" })),
    )
  })
  const seed = Effect.fnUntraced(function* (command: Seed) {
    const key = `timer/seed/${command.operationId}`
    const previous = yield* receipt(key, command)
    if (previous !== undefined) {
      yield* arm(yield* read())
      return previous
    }
    if (Option.isNone(importSupport))
      return yield* new TimerError({ reason: "Forbidden" })
    yield* importSupport.value.check(command.import, "Seed")
    const identity = parseTimerId(String(address.entityId))
    if (
      identity === null ||
      identity.machineId !== command.ownerMachineId ||
      (command.definition !== null &&
        identity.plugin !== command.definition.run.plugin) ||
      (command.queued ?? []).some(
        (entry) => entry.run.plugin !== identity.plugin,
      )
    )
      return yield* new TimerError({ reason: "Forbidden" })
    const state = yield* read()
    if (
      state.revision !== 0 ||
      state.ownerMachineId !== null ||
      state.desired !== null ||
      state.wakeAt !== null ||
      state.queued.length !== 0 ||
      state.active !== null
    ) {
      return yield* new TimerError({ reason: "RevisionConflict" })
    }
    if (command.definition !== null) {
      if (command.definition.run.machineId !== command.ownerMachineId) {
        return yield* new TimerError({ reason: "Forbidden" })
      }
      yield* nextCron(command.definition, command.definition.at)
    }
    if (
      (command.queued ?? []).some(
        (entry) => entry.run.machineId !== command.ownerMachineId,
      )
    ) {
      return yield* new TimerError({ reason: "Forbidden" })
    }
    const keys = (command.queued ?? []).map((entry) => entry.run.key)
    if (new Set(keys).size !== keys.length) {
      return yield* new TimerError({ reason: "OperationConflict" })
    }
    if (
      (command.queued ?? []).some(
        (entry) => entry.occurrence !== null && entry.occurrence.revision !== 1,
      ) ||
      (command.definition !== null &&
        (command.queued ?? []).some(
          (entry) =>
            entry.run.key === command.definition?.run.key &&
            (entry.occurrence === null ||
              entry.occurrence.scheduledAt !== command.definition.at),
        ))
    )
      return yield* new TimerError({ reason: "OperationConflict" })
    const now = yield* Clock.currentTimeMillis
    let wakeAt: number | null = null
    if (keys.length > 0) wakeAt = now
    else if (command.definition !== null)
      wakeAt = Math.max(now, command.definition.at)
    let next: State = {
      ...initial,
      revision: 1,
      generation: state.generation + 1,
      ownerMachineId: command.ownerMachineId,
      desired: command.definition,
      queued: [...(command.queued ?? [])],
      wakeAt,
    }
    yield* capacity(next)
    const active = yield* importSupport.value.validateSeed(
      identity.name,
      command,
    )
    if (active !== null) {
      next = {
        ...next,
        active,
        queued: next.queued.filter((entry) => entry.run.key !== active.run.key),
        wakeAt: now,
      }
      yield* capacity(next)
    }
    yield* storage.transaction(
      Effect.gen(function* () {
        yield* write(next)
        yield* storage.put("timer/import", { command, activated: false })
        yield* storage.put(key, {
          fingerprint: command[PrimaryKey.symbol](),
          revision: next.revision,
        })
      }),
    )
    yield* checkpoint("ControlCommitted")
    yield* arm(next)
    return next.revision
  })
  const change = Effect.fnUntraced(function* (
    command: Save | Cancel,
    definition: Definition | null,
  ) {
    const key = `timer/operation/${command.operationId}`
    const previous = yield* receipt(key, command)
    if (previous !== undefined) {
      yield* arm(yield* read())
      return previous
    }
    if (definition !== null) yield* nextCron(definition, definition.at)
    const state = yield* read()
    const imported = yield* seedState()
    if (imported !== null) {
      if (Option.isNone(importSupport))
        return yield* new TimerError({ reason: "Forbidden" })
      yield* importSupport.value.check(imported.command.import, "Activate")
    }
    yield* authorize(
      command.authorizedMachineId,
      state,
      definition?.run.machineId ?? null,
      definition?.run.plugin,
    )
    if (state.revision !== command.expectedRevision) {
      return yield* new TimerError({ reason: "RevisionConflict" })
    }
    if (
      command.authorizedGeneration !== undefined &&
      command.authorizedGeneration !== state.generation
    ) {
      return yield* new TimerError({ reason: "RevisionConflict" })
    }
    const now = yield* Clock.currentTimeMillis
    const next: State = {
      ...state,
      revision: state.revision + 1,
      generation: state.generation + 1,
      desired: definition,
      ownerMachineId: definition?.run.machineId ?? state.ownerMachineId,
      queued: state.queued.filter((entry) => entry.occurrence === null),
      wakeAt: now,
    }
    yield* capacity(next)
    yield* storage.transaction(
      Effect.gen(function* () {
        yield* write(next)
        yield* storage.put("timer/import", null)
        yield* storage.put(key, {
          fingerprint: command[PrimaryKey.symbol](),
          revision: next.revision,
        })
      }),
    )
    yield* checkpoint("ControlCommitted")
    yield* arm(next)
    return next.revision
  })

  const queue = Effect.fnUntraced(function* (command: Queue) {
    const imported = yield* seedState()
    if (imported !== null) {
      if (Option.isNone(importSupport)) {
        return yield* new TimerError({ reason: "Forbidden" })
      }
      yield* importSupport.value.check(imported.command.import, "Activate")
    }
    const key = `timer/queued/${command.run.key}`
    if ((yield* receipt(key, command)) !== undefined) {
      yield* arm(yield* read())
      return
    }
    const state = yield* read()
    yield* authorize(
      command.authorizedMachineId,
      state,
      command.run.machineId,
      command.run.plugin,
    )
    if (
      command.authorizedGeneration !== undefined &&
      command.authorizedGeneration !== state.generation
    ) {
      return yield* new TimerError({ reason: "RevisionConflict" })
    }
    if (state.queued.length >= 128) {
      return yield* new TimerError({ reason: "QueueFull" })
    }
    const next: State = {
      ...state,
      ownerMachineId: state.ownerMachineId ?? command.run.machineId,
      generation: state.generation + 1,
      queued: [...state.queued, { run: command.run, occurrence: null }],
      wakeAt: yield* Clock.currentTimeMillis,
    }
    yield* capacity(next)
    yield* storage.transaction(
      Effect.gen(function* () {
        yield* write(next)
        yield* storage.put(key, {
          fingerprint: command[PrimaryKey.symbol](),
          revision: 1,
        })
      }),
    )
    yield* checkpoint("ControlCommitted")
    yield* arm(next)
  })

  const observe = Effect.fnUntraced(function* (state: State) {
    if (state.active !== null) {
      const observed = yield* support.reconcile(state.active)
      yield* checkpoint("DispatchObserved")
      if (observed._tag === "Finished") {
        yield* checkpoint("CompletionObserved")
        const occurrence = state.active.occurrence
        let desired = state.desired
        if (
          occurrence !== null &&
          desired !== null &&
          occurrence.revision === state.revision &&
          occurrence.scheduledAt === desired.at
        ) {
          const following = yield* nextCron(
            desired,
            Math.max(yield* Clock.currentTimeMillis, observed.completedAt),
          )
          desired = following === null ? null : { ...desired, at: following }
        }
        state = { ...state, active: null, desired }
        yield* write(state)
        yield* checkpoint("CompletionWritten")
      }
    }
    return state
  })

  const wake = Effect.fn("CloudTimer.wake")(function* (command: Wake) {
    let state = yield* read()
    let imported = yield* seedState()
    if (command.generation !== state.generation) return yield* arm(state)
    const now = yield* Clock.currentTimeMillis
    if (imported !== null && !imported.activated) {
      if (Option.isNone(importSupport)) {
        return yield* new TimerError({ reason: "Forbidden" })
      }
      const opened = yield* importSupport.value
        .check(imported.command.import, "Activate")
        .pipe(
          Effect.as(true),
          Effect.catchTag("TimerError", (error) =>
            error.reason === "Forbidden"
              ? Effect.succeed(false)
              : Effect.fail(error),
          ),
        )
      if (!opened) {
        const held = {
          ...state,
          generation: state.generation + 1,
          wakeAt: now + 1000,
        }
        yield* write(held)
        return yield* arm(held)
      }
      imported = { ...imported, activated: true }
      yield* storage.put("timer/import", imported)
    }
    if (
      Option.isSome(importSupport) &&
      !(yield* importSupport.value.executionAllowed)
    ) {
      const held = {
        ...state,
        generation: state.generation + 1,
        wakeAt: now + 1000,
      }
      yield* write(held)
      return yield* arm(held)
    }
    state = yield* observe(state)
    const desired = state.desired
    if (desired !== null && desired.at <= now) {
      const matches = (entry: State["active"]) =>
        entry !== null &&
        entry.occurrence !== null &&
        entry.occurrence.revision === state.revision &&
        entry.occurrence.scheduledAt === desired.at
      if (!matches(state.active) && !state.queued.some(matches)) {
        state = {
          ...state,
          queued: [
            ...state.queued,
            {
              run: {
                ...desired.run,
                key:
                  imported !== null &&
                  state.revision === 1 &&
                  imported.command.definition?.at === desired.at
                    ? desired.run.key
                    : occurrenceKey(
                        address.entityId,
                        state.revision,
                        desired.at,
                      ),
              },
              occurrence: {
                revision: state.revision,
                scheduledAt: desired.at,
              },
            },
          ],
        }
        yield* write(state)
        yield* checkpoint("QueuedWritten")
      }
    }
    if (state.active === null) {
      const queued = state.queued[0]
      if (queued !== undefined && (yield* support.ready(queued))) {
        state = {
          ...state,
          queued: state.queued.slice(1),
          active: queued,
        }
        yield* write(state)
        yield* checkpoint("AdmittedWritten")
        state = yield* observe(state)
      }
    }
    let wakeAt: number | null = null
    if (state.active !== null || state.queued.length > 0) wakeAt = now + 1000
    else if (state.desired !== null) {
      wakeAt = state.desired.at > now ? state.desired.at : now + 1000
    }
    const next: State = {
      ...state,
      generation: state.generation + 1,
      wakeAt,
    }
    yield* write(next)
    yield* checkpoint("WakeWritten")
    yield* arm(next)
  })

  const replayUnavailable = <A>(operation: Effect.Effect<A, TimerError>) =>
    operation.pipe(
      Effect.catchTag("TimerError", (error) =>
        error.reason === "DispatchUnavailable"
          ? Effect.die(error)
          : Effect.fail(error),
      ),
    )
  return Timer.of({
    seed: ({ payload }) => replayUnavailable(seed(payload)),
    save: ({ payload }) =>
      replayUnavailable(change(payload, payload.definition)),
    cancel: ({ payload }) => replayUnavailable(change(payload, null)),
    queue: ({ payload }) => replayUnavailable(queue(payload)),
    wake: ({ payload }) => wake(payload).pipe(Effect.orDie),
    inspect: () => read(),
    inspectForMachine: ({ payload }) =>
      Effect.gen(function* () {
        const state = yield* read()
        if (
          parseTimerId(String(address.entityId))?.machineId !==
          payload.machineId
        ) {
          return yield* new TimerError({ reason: "Forbidden" })
        }
        if (state.ownerMachineId === null && state.revision === 0) {
          return yield* new TimerError({ reason: "NotFound" })
        }
        const runs = [
          ...state.queued.map((entry) => entry.run),
          ...(state.active === null ? [] : [state.active.run]),
          ...(state.desired === null ? [] : [state.desired.run]),
        ]
        if (
          state.ownerMachineId !== payload.machineId ||
          runs.some((run) => run.machineId !== payload.machineId)
        ) {
          return yield* new TimerError({ reason: "Forbidden" })
        }
        return state
      }),
  })
})
