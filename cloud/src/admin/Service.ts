import { and, eq, inArray, lt, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { alias } from "drizzle-orm/sqlite-core"
import { Clock, Context, DateTime, Effect, Layer, Schema } from "effect"
import { parseTimerId } from "../../../src/TimerIdentity.ts"
import { machineEligible } from "../connections/MachineContext.ts"
import { fingerprint } from "../entities/CommandIdentity.ts"
import { PoolClients } from "../entities/PoolClients.ts"
import { Cancel, TimerError } from "../entities/TimerProtocol.ts"
import type { Page } from "../entities/DirectoryProtocol.ts"
import type { MachineId } from "../execution/Protocol.ts"
import { ConnectionStore } from "../persistence/ConnectionStore.ts"
import { PluginStore } from "../persistence/PluginStore.ts"
import * as Persistence from "../persistence/Model.ts"
import { D1Binding } from "../storage/D1.ts"
import * as M from "./Model.ts"
import * as T from "./schema.ts"

export class AdminRuntime extends Context.Service<
  AdminRuntime,
  {
    readonly now: Effect.Effect<number>
  }
>()("chad/cloud/admin/Runtime") {}
export const runtimeLayer = Layer.succeed(AdminRuntime, {
  now: Clock.currentTimeMillis,
})

export class Admin extends Context.Service<
  Admin,
  {
    readonly status: (
      machineId: MachineId,
      input: M.StatusInput,
    ) => Effect.Effect<M.Status, M.AdminError>
    readonly dropPlugin: (
      machineId: MachineId,
      input: M.PluginInput,
    ) => Effect.Effect<typeof M.Dropped.Type, M.AdminError>
    readonly purgeTimers: (
      machineId: MachineId,
      input: M.PluginInput,
    ) => Effect.Effect<typeof M.Purged.Type, M.AdminError>
    readonly forgetConnection: (
      machineId: MachineId,
      input: M.ForgetInput,
    ) => Effect.Effect<void, M.AdminError>
  }
>()("chad/cloud/admin/Admin") {}

const unavailable = () => new M.AdminError({ reason: "unavailable" })
const corrupt = () => new M.AdminError({ reason: "corrupt_store" })
const persistenceError = (error: Persistence.PersistenceError) => {
  if (error.reason === "storage") return unavailable()
  return new M.AdminError({ reason: error.reason })
}
const query = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: unavailable })
const parse = <A>(schema: Schema.ConstraintDecoder<A>, value: unknown) =>
  Schema.decodeUnknownEffect(schema)(value).pipe(Effect.mapError(corrupt))
const reserved = (shard: string) =>
  shard.startsWith("timer-target/") || shard.startsWith("timer-original/")
const Count = M.Recent.fields.today

export const serviceLayer = Layer.effect(
  Admin,
  Effect.gen(function* () {
    const db = drizzle(yield* D1Binding)
    const plugins = yield* PluginStore
    const connections = yield* ConnectionStore
    const pool = yield* PoolClients
    const runtime = yield* AdminRuntime
    const workspaceFor = Effect.fn("Admin.workspaceFor")(function* (
      machineId: MachineId,
      requested: string | undefined,
    ) {
      const owner = alias(T.connectionOwners, "admin_owner")
      const rows = yield* query(() =>
        db
          .selectDistinct({ workspaceId: owner.workspaceId })
          .from(owner)
          .where(
            and(
              machineEligible(
                { machineId, workspaceId: sql`${owner.workspaceId}` },
                sql`${owner.connectionId}`,
              ),
              requested === undefined
                ? undefined
                : eq(owner.workspaceId, requested),
            ),
          )
          .limit(2),
      )
      const assignments = yield* parse(
        Schema.Array(Schema.Struct({ workspaceId: Persistence.Identifier })),
        rows,
      )
      if (assignments.length === 0)
        return yield* new M.AdminError({ reason: "forbidden" })
      if (assignments.length !== 1)
        return yield* new M.AdminError({ reason: "workspace_required" })
      const assignment = assignments[0]
      if (assignment === undefined) return yield* corrupt()
      return assignment.workspaceId
    })
    const walkTimers = Effect.fn("Admin.walkTimers")(function* (
      machineId: MachineId,
      visit: (
        entry: (typeof Page.Type.timers)[number],
        plugin: string,
      ) => Effect.Effect<void, M.AdminError>,
    ) {
      let after: string | null = null
      const seen = new Set<string>()
      for (let pageNumber = 0; pageNumber < 10_000; pageNumber++) {
        const page: typeof Page.Type = yield* pool
          .list({ machineId, after, limit: 16 })
          .pipe(Effect.mapError(() => unavailable()))
        for (const entry of page.timers) {
          const identity = parseTimerId(entry.timerId)
          if (identity === null) return yield* corrupt()
          if (
            identity.machineId !== machineId ||
            entry.state.ownerMachineId !== machineId
          )
            continue
          const runs = [
            ...(entry.state.desired === null ? [] : [entry.state.desired.run]),
            ...(entry.state.active === null ? [] : [entry.state.active.run]),
            ...entry.state.queued.map((queued) => queued.run),
          ]
          if (
            runs.some(
              (run) =>
                run.machineId !== machineId || run.plugin !== identity.plugin,
            )
          ) {
            return yield* corrupt()
          }
          yield* visit(entry, identity.plugin)
        }
        if (page.next === null) return
        if (seen.has(page.next)) return yield* corrupt()
        seen.add(page.next)
        after = page.next
      }
      return yield* unavailable()
    })

    const recent = Effect.fn("Admin.recent")(function* (
      machineId: MachineId,
      workspaceId: string,
      timezone: string,
      now: number,
    ) {
      const zone = yield* DateTime.zoneMakeNamedEffect(timezone).pipe(
        Effect.mapError(() => new M.AdminError({ reason: "invalid_input" })),
      )
      const today = DateTime.toEpochMillis(
        DateTime.startOf(
          DateTime.setZone(DateTime.makeUnsafe(now), zone),
          "day",
        ),
      )
      const base = sql`WITH live AS (
      SELECT r.turn_id AS turn,
        COALESCE(d.started_at,(SELECT MIN(first.created_at) FROM ${T.attempts} first
          WHERE first.request_key=r.request_key AND first.machine_id=${machineId})) AS started_at,
        d.ended_at AS ended_at,
        CASE WHEN json_extract(a.outcome,'$._tag')='Failed'
          THEN COALESCE(json_extract(a.outcome,'$.reason'),'Internal') ELSE NULL END AS reason,
        CASE WHEN json_type(d.native,'$.input_tokens')='integer'
          THEN json_extract(d.native,'$.input_tokens')
          ELSE COALESCE((SELECT MAX(json_extract(e.event,'$.inputTokens'))
            FROM ${T.events} e JOIN ${T.attempts} u ON u.attempt_id=e.attempt_id
            WHERE u.request_key=r.request_key AND u.machine_id=${machineId}
              AND json_extract(e.event,'$._tag')='Usage'),0) END AS input_tokens,
        CASE WHEN json_type(d.native,'$.output_tokens')='integer'
          THEN json_extract(d.native,'$.output_tokens')
          ELSE COALESCE((SELECT MAX(json_extract(e.event,'$.outputTokens'))
            FROM ${T.events} e JOIN ${T.attempts} u ON u.attempt_id=e.attempt_id
            WHERE u.request_key=r.request_key AND u.machine_id=${machineId}
              AND json_extract(e.event,'$._tag')='Usage'),0) END AS output_tokens,
        CASE WHEN a.session_id=r.session_id AND a.turn_id=r.turn_id
          AND (json_type(d.native,'$.input_tokens') IS NULL OR
            (json_type(d.native,'$.input_tokens')='integer' AND json_extract(d.native,'$.input_tokens')>=0))
          AND (json_type(d.native,'$.output_tokens') IS NULL OR
            (json_type(d.native,'$.output_tokens')='integer' AND json_extract(d.native,'$.output_tokens')>=0))
          THEN 1 ELSE 0 END AS valid
      FROM ${T.requests} r JOIN ${T.attempts} a ON a.request_key=r.request_key
      LEFT JOIN ${T.turnDetails} d ON d.request_key=r.request_key
      WHERE a.machine_id=${machineId} AND NOT EXISTS (
        SELECT 1 FROM ${T.attempts} newer WHERE newer.request_key=r.request_key
          AND newer.machine_id=${machineId} AND newer.rowid>a.rowid)
    ), historical AS (
      SELECT json_extract(h.value,'$.native.turn_id') AS turn,
        json_extract(h.value,'$.native.started_at') AS started_at,
        json_extract(h.value,'$.native.ended_at') AS ended_at,
        CASE WHEN json_extract(h.value,'$.native.outcome')='failed'
          THEN COALESCE(json_extract(h.value,'$.native.failure'),'Internal') ELSE NULL END AS reason,
        json_extract(h.value,'$.native.input_tokens') AS input_tokens,
        json_extract(h.value,'$.native.output_tokens') AS output_tokens,
        CASE WHEN json_extract(h.value,'$.native.request_key')=h.source_key
          AND json_extract(h.value,'$.native.session_id') IS h.session_id
          AND json_extract(h.value,'$.native.turn_id') IS h.turn_id
          THEN 1 ELSE 0 END AS valid
      FROM ${T.sourceReceipts} h
      WHERE h.workspace_id=${workspaceId} AND h.kind='turns'
        AND json_extract(h.value,'$.disposition')='historical'
        AND json_extract(h.value,'$.binding.machineId')=${machineId}
        AND json_extract(h.value,'$.binding.target.machineId')=${machineId}
        AND NOT EXISTS (SELECT 1 FROM ${T.requests} r WHERE r.request_key=h.source_key)
    ), turns AS (SELECT * FROM live UNION ALL SELECT * FROM historical)`
      const failed = yield* parse(
        M.Recent.fields.failed,
        yield* query(() =>
          db.all(sql`${base}
      SELECT reason,COUNT(*) AS count FROM turns WHERE reason IS NOT NULL AND ended_at>=${now - 86_400_000}
      GROUP BY reason ORDER BY count DESC,reason`),
        ),
      )
      const last = yield* parse(
        M.Recent.fields.last,
        yield* query(() =>
          db.all(sql`${base}
      SELECT turn,reason,ended_at AS at FROM turns WHERE reason IS NOT NULL AND turn IS NOT NULL
      ORDER BY ended_at DESC,turn DESC LIMIT 5`),
        ),
      )
      const totals = yield* parse(
        Schema.Array(
          Schema.Struct({
            today: Count,
            week: Count,
            invalid: Count,
          }),
        ),
        yield* query(() =>
          db.all(sql`${base} SELECT
      COALESCE(SUM(CASE WHEN started_at>=${today} THEN input_tokens+output_tokens ELSE 0 END),0) AS today,
      COALESCE(SUM(CASE WHEN started_at>=${now - 604_800_000} THEN input_tokens+output_tokens ELSE 0 END),0) AS week,
      COALESCE(SUM(CASE WHEN valid<>1 OR typeof(input_tokens)<>'integer' OR input_tokens<0
        OR typeof(output_tokens)<>'integer' OR output_tokens<0
        OR (started_at IS NOT NULL AND (typeof(started_at)<>'integer' OR started_at<0))
        OR (ended_at IS NOT NULL AND (typeof(ended_at)<>'integer' OR ended_at<0))
        OR (reason IS NOT NULL AND (typeof(ended_at)<>'integer' OR ended_at IS NULL))
        THEN 1 ELSE 0 END),0) AS invalid FROM turns`),
        ),
      )
      const total = totals[0]
      if (total === undefined || total.invalid !== 0) return yield* corrupt()
      return { failed, last, today: total.today, week: total.week }
    })

    const cleanChunks = Effect.fn("Admin.cleanChunks")(function* (
      workspaceId: string,
      machineId: MachineId,
      plugin: string,
      key: string,
      revision: number,
    ) {
      const where = and(
        eq(T.pluginGenerations.workspaceId, workspaceId),
        eq(T.pluginGenerations.scopeKind, "Machine"),
        eq(T.pluginGenerations.scopeOwner, machineId),
        eq(T.pluginGenerations.plugin, plugin),
        eq(T.pluginGenerations.key, key),
        lt(T.pluginGenerations.expectedRevision, revision),
      )
      yield* query(() =>
        db.batch([
          db
            .update(T.pluginRecords)
            .set({ generation: null })
            .where(
              and(
                eq(T.pluginRecords.workspaceId, workspaceId),
                eq(T.pluginRecords.scopeKind, "Machine"),
                eq(T.pluginRecords.scopeOwner, machineId),
                eq(T.pluginRecords.plugin, plugin),
                eq(T.pluginRecords.key, key),
                eq(T.pluginRecords.revision, revision),
                eq(T.pluginRecords.value, "null"),
              ),
            ),
          db
            .delete(T.pluginChunks)
            .where(
              and(
                eq(T.pluginChunks.workspaceId, workspaceId),
                eq(T.pluginChunks.scopeKind, "Machine"),
                eq(T.pluginChunks.scopeOwner, machineId),
                eq(T.pluginChunks.plugin, plugin),
                eq(T.pluginChunks.key, key),
                inArray(
                  T.pluginChunks.generation,
                  db
                    .select({ generation: T.pluginGenerations.generation })
                    .from(T.pluginGenerations)
                    .where(where),
                ),
              ),
            ),
          db.delete(T.pluginGenerations).where(where),
        ]),
      )
    })
    const dropPlugin = Effect.fn("Admin.dropPlugin")(function* (
      machineId: MachineId,
      input: M.PluginInput,
    ) {
      const workspaceId = yield* workspaceFor(machineId, input.workspaceId)
      if (input.plugin === "cron")
        return yield* new M.AdminError({ reason: "operator_required" })
      const scope = {
        _tag: "Machine",
        workspaceId,
        machineId,
      } satisfies Persistence.Scope
      let after = ""
      let count = 0
      let found = false
      while (true) {
        const rows = yield* parse(
          Schema.Array(Schema.Struct({ key: Persistence.Identifier })),
          yield* query(() =>
            db.all(sql`
        SELECT key FROM (
          SELECT key FROM ${T.pluginRecords} WHERE workspace_id=${workspaceId}
            AND scope_kind='Machine' AND scope_owner=${machineId} AND plugin=${input.plugin}
          UNION SELECT key FROM ${T.pluginGenerations} WHERE workspace_id=${workspaceId}
            AND scope_kind='Machine' AND scope_owner=${machineId} AND plugin=${input.plugin}
        ) WHERE key>${after} ORDER BY key LIMIT 50`),
          ),
        )
        if (rows.length === 0) return { keys: found ? count : null }
        found = true
        for (const { key } of rows) {
          const address = { scope, plugin: input.plugin, key }
          const current = yield* plugins
            .getHead(address)
            .pipe(Effect.mapError(persistenceError))
          const cleared = yield* plugins
            .compareAndSet({
              ...address,
              expectedRevision: current?.revision ?? 0,
              value: null,
              provenance: {
                sourceStore: "machine-admin",
                sourceKey: key,
                sourceVersion: "1",
                importId: null,
              },
            })
            .pipe(Effect.mapError(persistenceError))
          if (current !== null && current.value !== null) count++
          yield* cleanChunks(
            workspaceId,
            machineId,
            input.plugin,
            key,
            cleared.revision,
          )
          after = key
        }
      }
    })
    return Admin.of({
      status: Effect.fn("Admin.status")(function* (machineId, input) {
        const workspaceId = yield* workspaceFor(machineId, input.workspaceId)
        const now = yield* runtime.now
        const result = yield* recent(
          machineId,
          workspaceId,
          input.timezone,
          now,
        )
        const counts = new Map<
          string,
          { plugin: string; count: number; overdue: number }
        >()
        yield* walkTimers(machineId, (entry, plugin) =>
          Effect.sync(() => {
            if (entry.state.desired === null) return
            const count = counts.get(plugin) ?? { plugin, count: 0, overdue: 0 }
            count.count++
            if (entry.state.desired.at <= now) count.overdue++
            counts.set(plugin, count)
          }),
        )
        return {
          recent: result,
          timers: [...counts.values()].sort((a, b) =>
            a.plugin.localeCompare(b.plugin),
          ),
        }
      }),
      dropPlugin,
      purgeTimers: Effect.fn("Admin.purgeTimers")(function* (machineId, input) {
        yield* workspaceFor(machineId, input.workspaceId)
        if (input.plugin === "cron")
          return yield* new M.AdminError({ reason: "operator_required" })
        let count = 0
        yield* walkTimers(
          machineId,
          Effect.fnUntraced(function* (entry, plugin) {
            if (plugin !== input.plugin || entry.state.desired === null) return
            yield* pool
              .timers(entry.timerId)
              .cancel(
                new Cancel({
                  operationId: `admin-purge/${fingerprint([machineId, input.plugin, entry.timerId, entry.state.revision, entry.state.generation])}`,
                  expectedRevision: entry.state.revision,
                  authorizedMachineId: machineId,
                  authorizedGeneration: entry.state.generation,
                }),
              )
              .pipe(
                Effect.mapError((error) => {
                  if (
                    error instanceof TimerError &&
                    error.reason === "Forbidden"
                  )
                    return new M.AdminError({ reason: "forbidden" })
                  if (
                    error instanceof TimerError &&
                    error.reason === "RevisionConflict"
                  )
                    return new M.AdminError({ reason: "conflict" })
                  return unavailable()
                }),
              )
            count++
          }),
        )
        return { count }
      }),
      forgetConnection: Effect.fn("Admin.forgetConnection")(
        function* (machineId, input) {
          const workspaceId = yield* workspaceFor(machineId, input.workspaceId)
          const owner = { workspaceId, connectorId: machineId }
          yield* connections
            .authorize(owner, input.connection)
            .pipe(Effect.mapError(persistenceError))
          let after: string | undefined
          while (true) {
            const page = yield* connections
              .list(owner, {
                connectionId: input.connection,
                limit: 50,
                ...(after === undefined ? {} : { after }),
              })
              .pipe(Effect.mapError(persistenceError))
            for (const record of page.items) {
              if (record.resume === null || reserved(record.shardId)) continue
              yield* connections
                .update(owner, {
                  connectionId: input.connection,
                  shardId: record.shardId,
                  expectedRevision: record.revision,
                  resume: null,
                })
                .pipe(Effect.mapError(persistenceError))
            }
            if (page.next === null) return
            if (page.next === after) return yield* corrupt()
            after = page.next
          }
        },
      ),
    })
  }),
)

export const layer = serviceLayer.pipe(Layer.provide(runtimeLayer))
