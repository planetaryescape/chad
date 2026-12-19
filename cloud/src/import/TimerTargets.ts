import { Context, Effect, Layer, Schema } from "effect"
import {
  timerId as targetTimerId,
  parseTimerId,
} from "../../../src/TimerIdentity.ts"
import { PoolClients } from "../entities/PoolClients.ts"
import { TimerId } from "../entities/DirectoryProtocol.ts"
import { Admitted, Seed, TimerError } from "../entities/TimerProtocol.ts"
import {
  TimerTargetImport,
  nativeThreadMapping,
} from "../entities/TimerTargetsD1.ts"
import { targetImportLive } from "../entities/TimerAuthorityD1.ts"
import { timerRequestPayload } from "../entities/TimerPayload.ts"
import { D1ExecutionStore, canonical } from "../execution/D1Store.ts"
import * as Execution from "../execution/Protocol.ts"
import { executionRuntimeLive } from "../execution/Runtime.ts"
import {
  TimerImport,
  layer as timerImportLayer,
} from "../entities/TimerImportD1.ts"
import * as Persistence from "../persistence/Model.ts"
import { Mutation, PluginStore } from "../persistence/PluginStore.ts"
import { ImportInvalid } from "./Envelope.ts"
import { ImportGate } from "./Gate.ts"
import { sha256, type ImportPlan } from "./Plan.ts"
import { Definition as CronDefinition, CronError } from "../cron/Model.ts"
import { CronStore } from "../cron/Store.ts"

export class TimerImportTargets extends Context.Service<
  TimerImportTargets,
  {
    readonly prepare: (
      plan: ImportPlan,
      start: number,
      end: number,
    ) => Effect.Effect<void, ImportInvalid>
    readonly apply: (
      plan: ImportPlan,
      start: number,
      end: number,
    ) => Effect.Effect<void, ImportInvalid>
  }
>()("chad/cloud/import/TimerImportTargets") {}

const queuedOnly = (plan: ImportPlan) => {
  const represented = new Set([
    ...plan.timers.map((entry) =>
      targetTimerId(
        entry.definition?.run.machineId ?? "",
        entry.source.plugin,
        entry.source.name,
      ),
    ),
    ...plan.cronJobs
      .filter((entry) => !entry.source.enabled)
      .map((entry) =>
        targetTimerId(entry.machineId ?? "", "cron", entry.timerName),
      ),
  ])
  return Array.from(
    new Set(
      plan.queuedRuns.map((entry) =>
        targetTimerId(
          entry.machineId ?? "",
          entry.source.plugin,
          entry.source.name,
        ),
      ),
    ),
  ).filter((id) => !represented.has(id))
}

export const timerTargetCount = (plan: ImportPlan) =>
  plan.timerTargets.length +
  plan.timers.length +
  plan.cronJobs.length +
  queuedOnly(plan).length

const failure = (error: unknown) => {
  if (error instanceof TimerError && error.reason === "QueueFull")
    return new ImportInvalid({ reason: "Limit" })
  if (
    (error instanceof TimerError &&
      (error.reason === "RevisionConflict" ||
        error.reason === "OperationConflict")) ||
    (error instanceof Persistence.PersistenceError &&
      error.reason === "conflict") ||
    (error instanceof CronError && error.reason === "conflict")
  )
    return new ImportInvalid({ reason: "Conflict" })
  return new ImportInvalid({ reason: "Target" })
}

export const timerTargetsLayer = Layer.effect(
  TimerImportTargets,
  Effect.gen(function* () {
    const pool = yield* PoolClients
    const plugins = yield* PluginStore
    const gate = yield* ImportGate
    const targetImport = yield* TimerTargetImport
    const execution = yield* D1ExecutionStore
    const timerImport = yield* TimerImport
    const cron = yield* CronStore
    const page = Effect.fnUntraced(function* (
      plan: ImportPlan,
      start: number,
      end: number,
      phase: "Prepare" | "Apply",
    ) {
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        end < start ||
        end - start > 32
      )
        return yield* new ImportInvalid({ reason: "Limit" })
      const state = yield* gate.status
      if (
        !state ||
        (state.phase !== "Staging" && state.phase !== "Activating") ||
        state.workspaceId !== plan.settings.workspaceId ||
        state.importId !== plan.settings.importId ||
        state.planDigest !== plan.planDigest ||
        state.sourceDigest !== plan.sourceDigest
      )
        return yield* new ImportInvalid({ reason: "Conflict" })
      const timers = []
      const jobs = []
      const targets = []
      const queueIds = queuedOnly(plan)
      const targetCount = plan.timerTargets.length
      const total =
        targetCount +
        plan.timers.length +
        plan.cronJobs.length +
        queueIds.length
      const identity = {
        workspaceId: plan.settings.workspaceId,
        importId: plan.settings.importId,
        sourceDigest: plan.sourceDigest,
        planDigest: plan.planDigest,
      }
      for (let index = start; index < Math.min(end, total); index++) {
        const target = plan.timerTargets[index]
        if (target) {
          yield* targetImport
            .prepare(identity, target)
            .pipe(Effect.mapError(failure))
          const mapping = nativeThreadMapping(
            target.target,
            target.session.threadId,
          )
          const mutation = yield* Persistence.decode(Mutation, {
            scope: {
              _tag: "Machine",
              workspaceId: plan.settings.workspaceId,
              machineId: target.machineId,
            },
            plugin: target.plugin,
            key: mapping.key,
            expectedRevision: 0,
            value: mapping.value,
            provenance: {
              sourceStore: "timer-target",
              sourceKey: target.sourceThread,
              sourceVersion: plan.sourceDigest,
              importId: plan.settings.importId,
            },
          }).pipe(
            Effect.mapError(() => new ImportInvalid({ reason: "Target" })),
          )
          const previous = yield* plugins
            .get({
              scope: mutation.scope,
              plugin: mutation.plugin,
              key: mutation.key,
            })
            .pipe(Effect.mapError(failure))
          if (
            previous &&
            (JSON.stringify(previous.value) !==
              JSON.stringify(mutation.value) ||
              JSON.stringify(previous.provenance) !==
                JSON.stringify(mutation.provenance))
          )
            return yield* new ImportInvalid({ reason: "Conflict" })
          targets.push({ target, mutation, previous })
          continue
        }
        const position = index - targetCount
        const entry = plan.timers[position]
        if (entry) {
          if (entry.definition === null)
            return yield* new ImportInvalid({ reason: "Blocked" })
          const timerId = yield* Persistence.decode(
            TimerId,
            targetTimerId(
              entry.definition.run.machineId,
              entry.source.plugin,
              entry.source.name,
            ),
          ).pipe(Effect.mapError(() => new ImportInvalid({ reason: "Target" })))
          const job = plan.cronJobs.find(
            (job) =>
              entry.source.plugin === "cron" &&
              job.timerName === entry.source.name,
          )
          timers.push({
            timerId,
            definition: job?.source.enabled === false ? null : entry.definition,
            ownerMachineId: entry.definition.run.machineId,
          })
          continue
        }
        if (position >= plan.timers.length + plan.cronJobs.length) {
          const id =
            queueIds[position - plan.timers.length - plan.cronJobs.length]
          const run = plan.queuedRuns.find(
            (entry) =>
              targetTimerId(
                entry.machineId ?? "",
                entry.source.plugin,
                entry.source.name,
              ) === id,
          )
          if (!id || !run?.definition || !run.machineId)
            return yield* new ImportInvalid({ reason: "Blocked" })
          const timerId = yield* Persistence.decode(TimerId, id).pipe(
            Effect.mapError(() => new ImportInvalid({ reason: "Target" })),
          )
          timers.push({
            timerId,
            definition: null,
            ownerMachineId: run.machineId,
          })
          continue
        }
        const job = plan.cronJobs[position - plan.timers.length]
        if (
          !job ||
          job.machineId === null ||
          job.timezone === null ||
          (job.source.started &&
            !plan.reconciliations.some(
              (entry) =>
                entry.table === "plugin_kv_cron" &&
                entry.key === `${job.source.name}/started`,
            ) &&
            !plan.pendingRequests.some(
              (entry) =>
                entry.continuation &&
                entry.admission.turnId === job.source.started?.turn,
            ))
        )
          return yield* new ImportInvalid({ reason: "Blocked" })
        const definition = yield* Schema.decodeUnknownEffect(CronDefinition)({
          workspaceId: job.workspaceRecord.workspaceId,
          targetMachineId: job.workspaceRecord.targetMachineId,
          timezone: job.workspaceRecord.timezone,
          job: job.workspaceRecord.job,
        }).pipe(Effect.mapError(() => new ImportInvalid({ reason: "Target" })))
        yield* cron
          .prepareImport(identity, definition)
          .pipe(Effect.mapError(failure))
        jobs.push(definition)
        if (!job.source.enabled) {
          const timerId = yield* Persistence.decode(
            TimerId,
            targetTimerId(job.machineId, "cron", job.timerName),
          ).pipe(Effect.mapError(() => new ImportInvalid({ reason: "Target" })))
          timers.push({
            timerId,
            definition: null,
            ownerMachineId: job.machineId,
          })
        }
      }
      const seeds = yield* Effect.forEach(
        timers,
        (entry) =>
          Effect.gen(function* () {
            const queued = yield* Effect.forEach(
              plan.queuedRuns.filter(
                (run) =>
                  targetTimerId(
                    run.machineId ?? "",
                    run.source.plugin,
                    run.source.name,
                  ) === entry.timerId,
              ),
              Effect.fnUntraced(function* (run) {
                if (!run.definition || run.machineId !== entry.ownerMachineId)
                  return yield* new ImportInvalid({ reason: "Blocked" })
                const terminal = plan.source.turns.find(
                  (turn) => turn.request_key === run.source.key,
                )
                if (
                  terminal !== undefined &&
                  terminal.outcome !== null &&
                  terminal.turn_id === null
                )
                  return yield* new ImportInvalid({ reason: "Blocked" })
                if (
                  run.source.scheduledAt !== undefined &&
                  entry.definition?.at !== run.source.scheduledAt &&
                  !run.continuation
                )
                  return yield* new ImportInvalid({ reason: "Blocked" })
                const admitted = yield* Schema.decodeUnknownEffect(Admitted)({
                  run: run.definition.run,
                  occurrence:
                    run.source.scheduledAt === undefined
                      ? null
                      : {
                          revision: 1,
                          scheduledAt: run.source.scheduledAt,
                        },
                }).pipe(
                  Effect.mapError(
                    () => new ImportInvalid({ reason: "Target" }),
                  ),
                )
                if (run.continuation) {
                  if (!terminal?.turn_id)
                    return yield* new ImportInvalid({ reason: "Blocked" })
                  const key = yield* Persistence.decode(
                    Execution.RequestKey,
                    run.source.key,
                  ).pipe(
                    Effect.mapError(
                      () => new ImportInvalid({ reason: "Target" }),
                    ),
                  )
                  const saved = yield* execution.request(key).pipe(
                    Effect.catchTag("ExecutionError", (error) =>
                      error.reason === "NotFound"
                        ? Effect.succeed(null)
                        : Effect.fail(new ImportInvalid({ reason: "Target" })),
                    ),
                    Effect.mapError(
                      () => new ImportInvalid({ reason: "Target" }),
                    ),
                  )
                  if (saved === null) {
                    const expected = plan.executionRequests.find(
                      (entry) =>
                        entry.admission.requestKey === key &&
                        entry.admission.turnId === terminal.turn_id &&
                        canonical(entry.admission.payload) ===
                          canonical(
                            timerRequestPayload(run.source.name, admitted),
                          ),
                    )
                    if (phase === "Prepare" && expected) return admitted
                    return yield* new ImportInvalid({ reason: "Blocked" })
                  }
                  const session = yield* execution
                    .session(saved.work.sessionId)
                    .pipe(
                      Effect.mapError(
                        () => new ImportInvalid({ reason: "Blocked" }),
                      ),
                    )
                  if (
                    saved.work.turnId !== terminal.turn_id ||
                    session.machineId !== entry.ownerMachineId ||
                    session.threadId !== admitted.run.thread ||
                    canonical(saved.work.payload) !==
                      canonical(timerRequestPayload(run.source.name, admitted))
                  )
                    return yield* new ImportInvalid({ reason: "Conflict" })
                }
                return admitted
              }),
            )
            const operationId = yield* sha256(
              JSON.stringify([
                plan.settings.importId,
                plan.planDigest,
                entry.timerId,
              ]),
            )
            const runs = [
              ...(entry.definition === null ? [] : [entry.definition.run]),
              ...queued.map((entry) => entry.run),
            ]
            for (const run of runs) {
              const route = plan.timerTargets.find(
                (target) =>
                  target.machineId === run.machineId &&
                  target.plugin === run.plugin &&
                  target.session.threadId === run.thread,
              )
              if (!route) return yield* new ImportInvalid({ reason: "Blocked" })
              if (run.mention !== null && run.mention !== route.target.actorId)
                yield* targetImport
                  .prepare(identity, {
                    ...route,
                    target: { ...route.target, actorId: run.mention },
                  })
                  .pipe(Effect.mapError(failure))
            }
            if (queued.length > 128)
              return yield* new ImportInvalid({ reason: "Limit" })
            const command = yield* Schema.decodeUnknownEffect(Seed)({
              operationId,
              definition: entry.definition,
              ownerMachineId: entry.ownerMachineId,
              queued,
              import: {
                workspaceId: plan.settings.workspaceId,
                importId: plan.settings.importId,
                sourceDigest: plan.sourceDigest,
                planDigest: plan.planDigest,
              },
            }).pipe(
              Effect.mapError(() => new ImportInvalid({ reason: "Target" })),
            )
            const existing = yield* pool
              .timers(entry.timerId)
              .inspect()
              .pipe(Effect.mapError(failure))
            const timerIdentity = parseTimerId(entry.timerId)
            if (timerIdentity === null)
              return yield* new ImportInvalid({ reason: "Target" })
            const active = yield* timerImport
              .validateSeed(timerIdentity.name, command)
              .pipe(Effect.mapError(failure))
            const waiting = queued.filter(
              (entry) => entry.run.key !== active?.run.key,
            )
            if (
              existing.revision !== 0 &&
              (existing.revision !== 1 ||
                existing.ownerMachineId !== entry.ownerMachineId ||
                JSON.stringify(existing.desired) !==
                  JSON.stringify(entry.definition) ||
                canonical(existing.active) !== canonical(active) ||
                canonical(existing.queued) !== canonical(waiting))
            )
              return yield* new ImportInvalid({ reason: "Conflict" })
            return { timerId: entry.timerId, command }
          }),
        { concurrency: 4 },
      )
      return { seeds, jobs, targets, identity }
    })
    const prepare = Effect.fnUntraced(function* (
      plan: ImportPlan,
      start: number,
      end: number,
    ) {
      yield* page(plan, start, end, "Prepare")
    })
    const apply = Effect.fnUntraced(function* (
      plan: ImportPlan,
      start: number,
      end: number,
    ) {
      const current = yield* page(plan, start, end, "Apply")
      yield* Effect.forEach(current.targets, (entry) =>
        Effect.gen(function* () {
          const session = yield* targetImport
            .apply(current.identity, entry.target)
            .pipe(Effect.mapError(failure))
          if (
            session.sessionId !== entry.target.session.sessionId ||
            session.threadId !== entry.target.session.threadId ||
            session.machineId !== entry.target.machineId
          )
            return yield* new ImportInvalid({ reason: "Conflict" })
          if (!entry.previous)
            yield* plugins
              .compareAndSet(entry.mutation)
              .pipe(Effect.mapError(failure))
        }),
      )
      yield* Effect.forEach(
        current.seeds,
        (entry) =>
          pool
            .timers(entry.timerId)
            .seed(entry.command)
            .pipe(Effect.mapError(failure)),
        { concurrency: 4 },
      )
      yield* Effect.forEach(
        current.jobs,
        (definition) =>
          cron
            .applyImport(current.identity, definition)
            .pipe(Effect.mapError(failure)),
        { concurrency: 4 },
      )
    })
    return TimerImportTargets.of({ prepare, apply })
  }),
)

export const timerTargets = timerTargetsLayer.pipe(
  Layer.provide(
    Layer.mergeAll(
      targetImportLive,
      timerImportLayer,
      D1ExecutionStore.layer.pipe(Layer.provide(executionRuntimeLive)),
    ),
  ),
)
