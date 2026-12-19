import { Context, Effect, Layer, Schema } from "effect"
import * as Persistence from "../persistence/Model.ts"
import { Mutation, PluginStore } from "../persistence/PluginStore.ts"
import { ConnectionStore } from "../persistence/ConnectionStore.ts"
import { ImportInvalid } from "./Envelope.ts"
import type { ImportPlan } from "./Plan.ts"
import { sha256 } from "./Plan.ts"
import { ApplicationImportTargets, ImportTargets } from "./Writer.ts"
import { ExecutionTargets } from "./ExecutionTargets.ts"
import { TimerImportTargets, timerTargetCount } from "./TimerTargets.ts"
import {
  WorkspaceImportTargets,
  workspaceTargetCount,
} from "./WorkspaceTargets.ts"
import { NoticeImportTargets } from "./ImportNotices.ts"
export const nativeApplicationTargetCount = (plan: ImportPlan) =>
  workspaceTargetCount(plan) +
  plan.scoped.length +
  plan.connections.length +
  timerTargetCount(plan) +
  plan.source.notices.length

const TargetProgress = Schema.Struct({
  planDigest: Schema.String,
  sourceDigest: Schema.String,
  completed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  total: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  executionCursor: Schema.NullOr(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  ),
})

export const nativeTargets = Layer.effectContext(
  Effect.gen(function* () {
    const workspace = yield* WorkspaceImportTargets
    const execution = yield* ExecutionTargets
    const timers = yield* TimerImportTargets
    const notices = yield* NoticeImportTargets
    const plugins = yield* PluginStore
    const connections = yield* ConnectionStore
    const connectionChanges = Effect.fnUntraced(function* (
      plan: ImportPlan,
      start: number,
      end: number,
    ) {
      return yield* Effect.forEach(
        plan.connections.slice(start, end),
        (entry) =>
          Effect.gen(function* () {
            const owner = {
              workspaceId: plan.settings.workspaceId,
              connectorId: entry.connectorId,
            }
            const address = {
              connectionId: entry.connectionId,
              shardId: entry.shardId,
            }
            yield* Persistence.encode(entry.resume).pipe(
              Effect.mapError(() => new ImportInvalid({ reason: "Target" })),
            )
            const previous = yield* connections.get(owner, address).pipe(
              Effect.catch((error) => {
                if (error.reason === "not_found") return Effect.succeed(null)
                return Effect.fail(new ImportInvalid({ reason: "Conflict" }))
              }),
            )
            if (
              previous &&
              JSON.stringify(previous.resume) !== JSON.stringify(entry.resume)
            ) {
              return yield* new ImportInvalid({ reason: "Conflict" })
            }
            return { owner, address, previous, resume: entry.resume }
          }),
      )
    })
    const scopedMutations = Effect.fnUntraced(function* (
      plan: ImportPlan,
      start: number,
      end: number,
    ) {
      return yield* Effect.forEach(plan.scoped.slice(start, end), (entry) =>
        Effect.gen(function* () {
          const mutation = yield* Persistence.decode(Mutation, {
            scope: entry.scope,
            plugin: entry.plugin,
            key: entry.key,
            expectedRevision: 0,
            value: entry.value,
            provenance: {
              sourceStore: entry.sourceTable,
              sourceKey: entry.key,
              sourceVersion: plan.sourceDigest,
              importId: plan.settings.importId,
            },
          }).pipe(
            Effect.mapError(() => new ImportInvalid({ reason: "Target" })),
          )
          yield* Persistence.encodePluginValue(mutation.value).pipe(
            Effect.mapError(() => new ImportInvalid({ reason: "Target" })),
          )
          const previous = yield* plugins
            .get({
              scope: mutation.scope,
              plugin: mutation.plugin,
              key: mutation.key,
            })
            .pipe(
              Effect.mapError(() => new ImportInvalid({ reason: "Target" })),
            )
          if (
            previous &&
            (JSON.stringify(previous.value) !==
              JSON.stringify(mutation.value) ||
              JSON.stringify(previous.provenance) !==
                JSON.stringify(mutation.provenance))
          )
            return yield* new ImportInvalid({ reason: "Conflict" })
          return { mutation, previous }
        }),
      )
    })
    const page = Effect.fnUntraced(function* (
      plan: ImportPlan,
      applicationOnly = false,
    ) {
      const suffix = applicationOnly ? "application-activation" : "activation"
      const key = `${yield* sha256(plan.settings.importId)}/${suffix}`
      const address = {
        scope: yield* Persistence.decode(Persistence.Scope, {
          _tag: "Workspace",
          workspaceId: plan.settings.workspaceId,
        }).pipe(Effect.mapError(() => new ImportInvalid({ reason: "Target" }))),
        plugin: "chad.import.staging",
        key,
      }
      const stored = yield* plugins
        .get(address)
        .pipe(Effect.mapError(() => new ImportInvalid({ reason: "Target" })))
      const workspaceCount = workspaceTargetCount(plan)
      const total = nativeApplicationTargetCount(plan)
      let completed = 0
      const hasExecution =
        plan.source.sessions.length +
          plan.source.turns.length +
          plan.source.steers.length +
          plan.source.prompts.length +
          plan.source.commands.length +
          plan.source.updates.length >
        0
      let executionCursor: number | null =
        !applicationOnly && hasExecution ? 0 : null
      if (stored) {
        if (stored.value?._tag !== "Json")
          return yield* new ImportInvalid({ reason: "Conflict" })
        const progress = yield* Persistence.decode(
          TargetProgress,
          stored.value.content,
        ).pipe(Effect.mapError(() => new ImportInvalid({ reason: "Conflict" })))
        if (
          progress.planDigest !== plan.planDigest ||
          progress.sourceDigest !== plan.sourceDigest ||
          progress.total !== total ||
          progress.completed > total
        ) {
          return yield* new ImportInvalid({ reason: "Conflict" })
        }
        completed = progress.completed
        executionCursor = progress.executionCursor
        if (applicationOnly && executionCursor !== null) {
          return yield* new ImportInvalid({ reason: "Conflict" })
        }
      }
      const through = Math.min(completed + 32, total)
      const scoped = yield* scopedMutations(
        plan,
        Math.max(0, completed - workspaceCount),
        Math.max(0, through - workspaceCount),
      )
      const connectionState = yield* connectionChanges(
        plan,
        Math.max(0, completed - workspaceCount - plan.scoped.length),
        Math.max(0, through - workspaceCount - plan.scoped.length),
      )
      return {
        address,
        stored,
        completed,
        through,
        total,
        workspaceCount,
        executionCursor,
        scoped,
        connectionState,
      }
    })
    const prepare = Effect.fnUntraced(function* (
      plan: ImportPlan,
      applicationOnly = false,
      cursor?: number,
    ) {
      if (!plan.sourceReady || plan.blockers.length > 0) {
        return yield* new ImportInvalid({ reason: "Blocked" })
      }
      const current = yield* page(plan, applicationOnly)
      if (
        cursor !== undefined &&
        (!Number.isSafeInteger(cursor) ||
          cursor < 0 ||
          cursor > current.completed)
      ) {
        return yield* new ImportInvalid({ reason: "Conflict" })
      }
      if (cursor !== undefined && cursor < current.completed) return
      if (!applicationOnly) yield* execution.prepare(plan)
      yield* workspace.prepare(plan)
      const offset =
        current.workspaceCount + plan.scoped.length + plan.connections.length
      yield* timers.prepare(
        plan,
        Math.max(0, current.completed - offset),
        Math.max(0, current.through - offset),
      )
      const noticeOffset = offset + timerTargetCount(plan)
      yield* notices.prepare(
        plan,
        Math.max(0, current.completed - noticeOffset),
        Math.max(0, current.through - noticeOffset),
      )
    })
    const apply = Effect.fnUntraced(function* (
      plan: ImportPlan,
      applicationOnly = false,
      cursor?: number,
    ) {
      if (!plan.sourceReady || plan.blockers.length > 0) {
        return yield* new ImportInvalid({ reason: "Blocked" })
      }
      const current = yield* page(plan, applicationOnly)
      if (
        cursor !== undefined &&
        (!Number.isSafeInteger(cursor) ||
          cursor < 0 ||
          cursor > current.completed)
      ) {
        return yield* new ImportInvalid({ reason: "Conflict" })
      }
      if (cursor !== undefined && cursor < current.completed) {
        return {
          nextCursor:
            current.completed === current.total ? null : current.completed,
        }
      }
      const { scoped, connectionState } = current
      let executionCursor = current.executionCursor
      let through = current.completed
      if (executionCursor !== null) {
        const applied = yield* execution.apply(plan, executionCursor, 32)
        executionCursor = applied.nextCursor
      } else {
        through = current.through
        yield* workspace.apply(
          plan,
          Math.min(current.completed, current.workspaceCount),
          Math.min(through, current.workspaceCount),
        )
        for (const entry of scoped) {
          if (!entry.previous)
            yield* plugins
              .compareAndSet(entry.mutation)
              .pipe(
                Effect.mapError(
                  () => new ImportInvalid({ reason: "Conflict" }),
                ),
              )
        }
        for (const entry of connectionState) {
          yield* connections
            .designate(entry.owner, {
              connectionId: entry.address.connectionId,
            })
            .pipe(
              Effect.mapError(() => new ImportInvalid({ reason: "Conflict" })),
            )
          if (!entry.previous)
            yield* connections
              .update(entry.owner, {
                ...entry.address,
                expectedRevision: 0,
                resume: entry.resume,
              })
              .pipe(
                Effect.mapError(
                  () => new ImportInvalid({ reason: "Conflict" }),
                ),
              )
        }
        const offset =
          current.workspaceCount + plan.scoped.length + plan.connections.length
        yield* timers.apply(
          plan,
          Math.max(0, current.completed - offset),
          Math.max(0, through - offset),
        )
        const noticeOffset = offset + timerTargetCount(plan)
        yield* notices.apply(
          plan,
          Math.max(0, current.completed - noticeOffset),
          Math.max(0, through - noticeOffset),
        )
      }
      if (
        through > current.completed ||
        executionCursor !== current.executionCursor
      ) {
        const content = yield* Persistence.decode(Schema.Json, {
          planDigest: plan.planDigest,
          sourceDigest: plan.sourceDigest,
          completed: through,
          total: current.total,
          executionCursor,
        }).pipe(Effect.mapError(() => new ImportInvalid({ reason: "Target" })))
        yield* plugins
          .compareAndSet({
            ...current.address,
            expectedRevision: current.stored?.revision ?? 0,
            value: { _tag: "Json", content },
            provenance: {
              sourceStore: "operational-activation",
              sourceKey: current.address.key,
              sourceVersion: plan.planDigest,
              importId: plan.settings.importId,
            },
          })
          .pipe(
            Effect.mapError(() => new ImportInvalid({ reason: "Conflict" })),
          )
      }
      return {
        nextCursor:
          executionCursor === null && through === current.total
            ? null
            : through,
        ...(executionCursor === null && through === current.total
          ? {
              verification: {
                sourceDigest: plan.sourceDigest,
                planDigest: plan.planDigest,
                operationalTables: applicationOnly
                  ? plan.applicationTables
                  : plan.operationalTables,
              },
            }
          : {}),
      }
    })
    const application = ApplicationImportTargets.of({
      prepare: (plan, cursor) => prepare(plan, true, cursor),
      apply: (plan, cursor) => apply(plan, true, cursor),
      verify: Effect.fnUntraced(function* (plan) {
        if (!plan.sourceReady || plan.blockers.length > 0) {
          return yield* new ImportInvalid({ reason: "Blocked" })
        }
        const current = yield* page(plan, true)
        if (
          (current.total > 0 && !current.stored) ||
          current.completed !== current.total ||
          current.executionCursor !== null
        ) {
          return yield* new ImportInvalid({ reason: "Blocked" })
        }
        return {
          sourceDigest: plan.sourceDigest,
          planDigest: plan.planDigest,
          operationalTables: plan.applicationTables,
        }
      }),
    })
    return Context.make(ImportTargets, {
      prepare: (plan) => prepare(plan),
      apply: (plan) => apply(plan),
    }).pipe(Context.add(ApplicationImportTargets, application))
  }),
)
