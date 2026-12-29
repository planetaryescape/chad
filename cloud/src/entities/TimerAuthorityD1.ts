import { and, eq, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Effect, Layer, Option, Schema } from "effect"
import { ChatThread } from "effect/chat"
import {
  PluginTurns,
  layer as pluginTurnsLayer,
} from "../connections/PluginTurns.ts"
import * as C from "../connections/Model.ts"
import { connectionPolicies } from "../connections/schema.ts"
import * as P from "../execution/Protocol.ts"
import { D1ExecutionStore, canonical } from "../execution/D1Store.ts"
import { ExecutionError } from "../execution/Errors.ts"
import { executionRuntimeLive } from "../execution/Runtime.ts"
import { sessionsD1Layer } from "../execution/SessionsD1.ts"
import { initialSnapshot } from "../execution/Snapshot.ts"
import { layer as connectionStoreLayer } from "../persistence/ConnectionStore.ts"
import { ConnectionStore, ownedBy } from "../persistence/ConnectionStore.ts"
import * as M from "../persistence/Model.ts"
import { D1Binding } from "../storage/D1.ts"
import { BackgroundScope, TimerAuthority } from "./TimerAuthority.ts"
import { TimerError } from "./TimerProtocol.ts"
import {
  ImportTarget,
  TimerTargetImport,
  anchor,
  owner,
  lookup,
  remember,
  sourceTarget,
} from "./TimerTargetsD1.ts"
import { TimerImport, layer as importLayer } from "./TimerImportD1.ts"
import { cronJobs } from "../cron/schema.ts"
import { Job as CronJob } from "../cron/Model.ts"

export const layer = Layer.effect(
  TimerAuthority,
  Effect.gen(function* () {
    const db = drizzle(yield* D1Binding)
    const store = yield* D1ExecutionStore
    const connections = yield* ConnectionStore
    const turns = yield* PluginTurns
    const binding = yield* D1Binding
    const importer = yield* TimerImport
    const classify = (error: unknown) => {
      if (error instanceof TimerError) return error
      if (error instanceof ExecutionError) {
        if (error.reason === "Forbidden" || error.reason === "WrongMachine") {
          return new TimerError({ reason: "Forbidden" })
        }
        if (error.reason === "NotFound" || error.reason === "SessionEnded") {
          return new TimerError({ reason: "NotFound" })
        }
      }
      if (
        error instanceof ExecutionError &&
        error.reason === "RequestConflict"
      ) {
        return new TimerError({ reason: "OperationConflict" })
      }
      if (error instanceof M.PersistenceError) {
        if (error.reason === "forbidden")
          return new TimerError({ reason: "Forbidden" })
        if (error.reason === "not_found")
          return new TimerError({ reason: "NotFound" })
        if (error.reason === "conflict")
          return new TimerError({ reason: "OperationConflict" })
      }
      return new TimerError({ reason: "DispatchUnavailable" })
    }
    const authorize = Effect.fnUntraced(function* (
      machineId: P.MachineId,
      scope: BackgroundScope,
    ) {
      const machine = (yield* store.machine(machineId)).safe
      if (machine.revoked || !machine.capabilities.includes(scope.plugin)) {
        return yield* new TimerError({ reason: "Forbidden" })
      }
      const connectorOwner = yield* owner(scope).pipe(
        Effect.provideService(D1Binding, binding),
      )
      yield* connections.authorize(connectorOwner, scope.connectionId)
      const policies = yield* M.query(() =>
        db
          .select()
          .from(connectionPolicies)
          .where(
            and(
              eq(connectionPolicies.workspaceId, scope.workspaceId),
              eq(connectionPolicies.connectionId, scope.connectionId),
            ),
          )
          .limit(1),
      )
      const policy = policies[0]
      if (policy === undefined)
        return yield* new TimerError({ reason: "Forbidden" })
      const actors = yield* M.readJson(
        C.Policy.fields.actorIds,
        policy.actorIds,
      )
      if (!actors.includes(scope.actorId)) {
        return yield* new TimerError({ reason: "Forbidden" })
      }
      return connectorOwner
    }, Effect.mapError(classify))
    const target = (machineId: P.MachineId, threadId: typeof P.ThreadId.Type) =>
      lookup(machineId, threadId).pipe(
        Effect.provideService(D1Binding, binding),
      )
    const cronJob = Effect.fn("TimerAuthority.cronJob")(function* (
      machineId: P.MachineId,
      scope: BackgroundScope,
      timerName: string,
    ) {
      if (scope.plugin !== "cron")
        return yield* new TimerError({ reason: "Forbidden" })
      const rows = yield* M.query(() =>
        db
          .select()
          .from(cronJobs)
          .where(
            and(
              eq(cronJobs.workspaceId, scope.workspaceId),
              eq(cronJobs.targetMachineId, machineId),
              sql`${cronJobs.jobId} IS NOT NULL`,
              sql`${cronJobs.name} || '#' || ${cronJobs.jobId} = ${timerName}`,
            ),
          )
          .limit(2),
      )
      const row = rows[0]
      if (rows.length !== 1 || row === undefined)
        return yield* new TimerError({ reason: "Forbidden" })
      const job = yield* M.readJson(CronJob, row.job)
      const source = ChatThread.fromString(job.thread)
      if (Option.isNone(source) || source.value.platform !== "discord")
        return yield* new TimerError({ reason: "Forbidden" })
      const mapped = yield* sourceTarget(scope, source.value.id).pipe(
        Effect.provideService(D1Binding, binding),
      )
      const address = {
        ...mapped,
        actorId: job.owner ?? mapped.actorId,
      }
      yield* authorize(machineId, { ...address, plugin: "cron" })
      return { row, job, target: address }
    }, Effect.mapError(classify))
    return TimerAuthority.of({
      resolveCronTarget: Effect.fn("TimerAuthority.resolveCronTarget")(
        function* (machineId, scope, timerName, sourceThread) {
          const { job, target } = yield* cronJob(machineId, scope, timerName)
          const source = ChatThread.fromString(sourceThread)
          if (
            Option.isNone(source) ||
            source.value.platform !== "discord" ||
            job.thread !== sourceThread
          )
            return yield* new TimerError({ reason: "Forbidden" })
          const session = yield* turns
            .resolveCron(
              machineId,
              {
                workspaceId: target.workspaceId,
                connectionId: target.connectionId,
                actorId: target.actorId,
                threadId: source.value.id,
              },
              timerName,
            )
            .pipe(
              Effect.mapError((error) =>
                error instanceof ExecutionError &&
                error.reason === "WrongMachine"
                  ? new TimerError({ reason: "OperationConflict" })
                  : error,
              ),
            )
          return { ...session, target }
        },
        Effect.mapError(classify),
      ),
      authorizeCronTimer: (machineId, scope, timerName) =>
        cronJob(machineId, scope, timerName).pipe(Effect.asVoid),
      authorizeCronCommand: Effect.fn("TimerAuthority.authorizeCronCommand")(
        function* (machineId, scope, timerName, command) {
          const {
            row,
            job,
            target: sourceTarget,
          } = yield* cronJob(machineId, scope, timerName)
          const run =
            command._tag === "Save" ? command.definition.run : command.run
          const threadId = yield* M.decode(P.ThreadId, run.thread)
          const mapped = yield* target(machineId, threadId)
          if (
            run.machineId !== machineId ||
            run.plugin !== "cron" ||
            run.label !== job.name ||
            run.prompt !== job.prompt ||
            run.mention !== (job.notify ? (job.owner ?? null) : null) ||
            mapped.workspaceId !== scope.workspaceId ||
            mapped.connectionId !== sourceTarget.connectionId ||
            job.thread !== `discord:${mapped.threadId}`
          )
            return yield* new TimerError({ reason: "Forbidden" })
          if (command._tag === "Save") {
            const definition = command.definition
            if (!job.enabled)
              return yield* new TimerError({ reason: "Forbidden" })
            if (job.at !== undefined) {
              if (definition.recurrence !== null || definition.at !== job.at)
                return yield* new TimerError({ reason: "Forbidden" })
            } else if (
              definition.recurrence === null ||
              definition.recurrence.cron !== job.cron ||
              definition.recurrence.timezone !== (job.timezone ?? row.timezone)
            )
              return yield* new TimerError({ reason: "Forbidden" })
          }
        },
        Effect.mapError(classify),
      ),
      resolveImportTarget: Effect.fn("TimerAuthority.resolveImportTarget")(
        function* (machineId, plugin, address, identity) {
          if (address.workspaceId !== identity.workspaceId) {
            return yield* new TimerError({ reason: "Forbidden" })
          }
          yield* importer.check(identity, "Seed")
          const connectorOwner = yield* authorize(machineId, {
            ...address,
            plugin,
          })
          const session = yield* turns.resolve(machineId, address)
          yield* remember(machineId, address, session, connectorOwner).pipe(
            Effect.provideService(ConnectionStore, connections),
            Effect.provideService(D1Binding, binding),
          )
          yield* importer.check(identity, "Seed")
          return session
        },
        Effect.mapError(classify),
      ),
      resolveCanonical: Effect.fn("TimerAuthority.resolveCanonical")(function* (
        machineId,
        threadId,
        capability,
      ) {
        const address = yield* target(machineId, threadId)
        yield* authorize(machineId, { ...address, plugin: capability.plugin })
        if (capability.mention !== null) {
          yield* authorize(machineId, {
            ...address,
            plugin: capability.plugin,
            actorId: capability.mention,
          })
        }
        const session = yield* turns.resolve(machineId, address)
        if (
          session.threadId !== threadId ||
          session.machineId !== machineId ||
          session.ended
        ) {
          return yield* new TimerError({ reason: "Forbidden" })
        }
        return { threadId: session.threadId, sessionId: session.sessionId }
      }, Effect.mapError(classify)),
      authorizeBackground: Effect.fn("TimerAuthority.authorizeBackground")(
        function* (machineId, raw, threadIds) {
          const scope = yield* Schema.decodeUnknownEffect(BackgroundScope)(
            raw,
          ).pipe(Effect.mapError(() => new TimerError({ reason: "Forbidden" })))
          yield* authorize(machineId, scope)
          const allowed = yield* Effect.forEach(
            [...new Set(threadIds)],
            Effect.fnUntraced(function* (threadId) {
              const address = yield* target(machineId, threadId).pipe(
                Effect.catchTag("TimerError", (error) =>
                  error.reason === "NotFound"
                    ? Effect.succeed(null)
                    : Effect.fail(error),
                ),
              )
              if (
                address === null ||
                address.workspaceId !== scope.workspaceId ||
                (scope.plugin !== "cron" &&
                  address.connectionId !== scope.connectionId)
              )
                return null
              const session = yield* turns.resolve(machineId, {
                ...address,
                actorId:
                  scope.plugin === "cron" ? address.actorId : scope.actorId,
              })
              if (
                session.threadId !== threadId ||
                session.machineId !== machineId ||
                session.ended
              )
                return null
              return threadId
            }),
            { concurrency: 4 },
          )
          return allowed.filter((threadId) => threadId !== null)
        },
        Effect.mapError(classify),
      ),
    })
  }),
)

const foundation = Layer.merge(
  D1ExecutionStore.layer.pipe(Layer.provide(executionRuntimeLive)),
  connectionStoreLayer,
)
const sessions = sessionsD1Layer.pipe(Layer.provide(foundation))
const turns = pluginTurnsLayer.pipe(
  Layer.provide(Layer.mergeAll(foundation, sessions, executionRuntimeLive)),
)
export const live = layer.pipe(
  Layer.provide(Layer.mergeAll(foundation, turns, importLayer)),
)

export const targetImportLayer = Layer.effect(
  TimerTargetImport,
  Effect.gen(function* () {
    const authority = yield* TimerAuthority
    const importer = yield* TimerImport
    const store = yield* D1ExecutionStore
    const connections = yield* ConnectionStore
    const binding = yield* D1Binding
    const classify = (error: unknown) =>
      error instanceof TimerError
        ? error
        : new TimerError({ reason: "DispatchUnavailable" })
    const existing = (sessionId: P.SessionId) =>
      store
        .session(sessionId)
        .pipe(
          Effect.catchTag("ExecutionError", (error) =>
            error.reason === "NotFound"
              ? Effect.succeed(null)
              : Effect.fail(error),
          ),
        )
    const prepare = Effect.fn("TimerTargetImport.prepare")(function* (
      identity: Parameters<TimerTargetImport["Service"]["prepare"]>[0],
      raw: typeof ImportTarget.Encoded,
    ) {
      const entry = yield* M.decode(ImportTarget, raw)
      if (identity.workspaceId !== entry.target.workspaceId) {
        return yield* new TimerError({ reason: "Forbidden" })
      }
      yield* importer.check(identity, "Seed")
      yield* authority.authorizeBackground(
        entry.machineId,
        {
          ...entry.target,
          plugin: entry.plugin,
        },
        [],
      )
      const connectorOwner = yield* owner(entry.target).pipe(
        Effect.provideService(D1Binding, binding),
      )
      const known = yield* anchor(entry.target, connectorOwner).pipe(
        Effect.provideService(ConnectionStore, connections),
        Effect.provideService(D1Binding, binding),
      )
      if (known !== null && known.threadId !== entry.session.threadId) {
        return yield* new TimerError({ reason: "OperationConflict" })
      }
      const saved = yield* existing(entry.session.sessionId)
      if (
        saved !== null &&
        (saved.machineId !== entry.machineId ||
          saved.threadId !== entry.session.threadId)
      )
        return yield* new TimerError({ reason: "OperationConflict" })
      return { entry, connectorOwner }
    }, Effect.mapError(classify))
    return TimerTargetImport.of({
      prepare: (identity, entry) =>
        prepare(identity, entry).pipe(Effect.asVoid),
      apply: Effect.fn("TimerTargetImport.apply")(function* (identity, raw) {
        const { entry, connectorOwner } = yield* prepare(identity, raw)
        let saved = yield* existing(entry.session.sessionId)
        if (saved === null) {
          yield* M.query(() =>
            store.db.run(sql`
            INSERT INTO execution_sessions (session_id,thread_id,machine_id,snapshot)
            SELECT ${entry.session.sessionId},${entry.session.threadId},${entry.machineId},${canonical(initialSnapshot())}
            WHERE EXISTS (
              SELECT 1 FROM import_gate WHERE id=1
                AND workspace_id=${identity.workspaceId} AND import_id=${identity.importId}
                AND source_digest=${identity.sourceDigest} AND plan_digest=${identity.planDigest}
                AND phase IN ('Staging','Activating')
            ) AND EXISTS (
              SELECT 1 FROM execution_machines m WHERE m.machine_id=${entry.machineId}
                AND m.revoked=0
                AND EXISTS (SELECT 1 FROM json_each(m.capabilities) WHERE value=${entry.plugin})
            ) AND ${ownedBy(connectorOwner, entry.target.connectionId)} AND EXISTS (
              SELECT 1 FROM connection_policies p WHERE p.workspace_id=${entry.target.workspaceId}
                AND p.connection_id=${entry.target.connectionId}
                AND EXISTS (SELECT 1 FROM json_each(p.actor_ids) WHERE value=${entry.target.actorId})
            )
            ON CONFLICT(session_id) DO NOTHING
          `),
          )
          saved = yield* store.session(entry.session.sessionId)
        }
        if (
          saved.machineId !== entry.machineId ||
          saved.threadId !== entry.session.threadId
        ) {
          return yield* new TimerError({ reason: "OperationConflict" })
        }
        yield* remember(
          entry.machineId,
          entry.target,
          saved,
          connectorOwner,
        ).pipe(
          Effect.provideService(ConnectionStore, connections),
          Effect.provideService(D1Binding, binding),
        )
        const resolved = yield* authority.resolveImportTarget(
          entry.machineId,
          entry.plugin,
          entry.target,
          identity,
        )
        if (resolved.threadId !== entry.session.threadId) {
          return yield* new TimerError({ reason: "OperationConflict" })
        }
        return resolved
      }, Effect.mapError(classify)),
    })
  }),
)

export const targetImportLive = targetImportLayer.pipe(
  Layer.provide(Layer.mergeAll(live, foundation, importLayer)),
)
