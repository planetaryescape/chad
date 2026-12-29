import {
  evictDurableObject,
  runDurableObjectAlarm,
  SELF,
} from "cloudflare:test"
import { env } from "cloudflare:workers"
import { Effect, Layer, Redacted, Schema } from "effect"
import { expect, it } from "vitest"
import { layer as poolLayer, PoolClients } from "../src/entities/PoolClients.ts"
import { D1Binding } from "../src/storage/D1.ts"
import {
  Address,
  layer as plugins,
  PluginStore,
} from "../src/persistence/PluginStore.ts"
import { gateLayer, ImportGate } from "../src/import/Gate.ts"
import { planImport } from "../src/import/Plan.ts"
import {
  TimerImportTargets,
  timerTargets,
  timerTargetCount,
} from "../src/import/TimerTargets.ts"
import type { Cell } from "../src/import/Envelope.ts"
import { CronStore, layer as cronStore } from "../src/cron/Store.ts"
import { layer as cronThreadAssignment } from "../src/entities/CronThreadAssignmentD1.ts"
import { timerId } from "../../src/TimerIdentity.ts"
import { layerD1 } from "../src/execution/D1.ts"
import { executionRuntimeLive } from "../src/execution/Runtime.ts"
import { Machines, Sessions } from "../src/execution/Services.ts"
import { owner, lookup } from "../src/entities/TimerTargetsD1.ts"
import * as P from "../src/execution/Protocol.ts"
import { layer as connectionStores } from "../src/persistence/ConnectionStore.ts"
import {
  Connections,
  layer as connectionServices,
} from "../src/connections/Connections.ts"
import { admissionThroughPool } from "../src/entities/PoolClients.ts"
import {
  ExecutionTargets,
  executionTargets,
} from "../src/import/ExecutionTargets.ts"

const targetId = (plugin: string, name: string) =>
  timerId("machine-1", plugin, name)

function fixture(
  data: Readonly<
    Record<
      string,
      ReadonlyArray<
        Readonly<Record<string, string | number | null | Uint8Array>>
      >
    >
  >,
) {
  const tables = Object.entries(data).map(([name, rows]) => {
    const columns = Object.keys(rows[0] ?? {})
    const records = rows.map((row) =>
      columns.map((column): Cell => {
        const value = row[column]
        if (value === null) return { type: "null" }
        if (typeof value === "string") return { type: "text", value }
        if (typeof value === "number")
          return { type: "integer", value: String(value) }
        if (value === undefined) throw new Error("Missing fixture cell")
        return {
          type: "blob",
          value: Array.from(value, (byte) =>
            byte.toString(16).padStart(2, "0"),
          ).join(""),
        }
      }),
    )
    return {
      name,
      columns,
      records,
      rowCount: rows.length,
      recordBytes: records.reduce(
        (sum, row) =>
          sum + new TextEncoder().encode(JSON.stringify(row)).length,
        0,
      ),
    }
  })
  return JSON.stringify({
    format: "chad-sqlite-export",
    version: 1,
    provenance: {
      sourceFile: "timers.sqlite",
      exportedAt: "2026-12-18T00:00:00Z",
      sqliteVersion: "3.53.0",
      userVersion: 0,
      schemaVersion: tables.length,
      snapshot: "sqlite-read-transaction",
    },
    schema: tables.map((table) => ({
      type: "table",
      name: table.name,
      tableName: table.name,
      sql: `CREATE TABLE "${table.name}" (${table.columns.join(", ")})`,
    })),
    tables,
  })
}

const stores = plugins.pipe(
  Layer.provideMerge(Layer.succeed(D1Binding, env.DB)),
)
const gate = gateLayer.pipe(Layer.provideMerge(stores))
const pool = poolLayer(SELF, Redacted.make("entities-proof"))
const execution = layerD1.pipe(
  Layer.provide(executionRuntimeLive),
  Layer.provide(Layer.succeed(D1Binding, env.DB)),
)
const connections = connectionServices.pipe(
  Layer.provide(
    Layer.mergeAll(
      execution,
      connectionStores.pipe(Layer.provide(Layer.succeed(D1Binding, env.DB))),
      admissionThroughPool.pipe(Layer.provide(pool)),
      Layer.succeed(D1Binding, env.DB),
      executionRuntimeLive,
    ),
  ),
)
const live = timerTargets.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      gate,
      pool,
      execution,
      connections,
      executionTargets.pipe(Layer.provide(gate)),
      cronStore.pipe(
        Layer.provide(cronThreadAssignment),
        Layer.provide(Layer.succeed(D1Binding, env.DB)),
      ),
    ),
  ),
)
const setup = Effect.gen(function* () {
  const machines = yield* Machines
  yield* machines.register({
    machineId: P.MachineId.make("machine-1"),
    name: "Timer import fixture",
    credentialHash: "timer-import-fixture-hash",
    capabilities: ["fixture", "cron"],
  })
  yield* machines.register({
    machineId: P.MachineId.make("gateway-1"),
    name: "Timer source gateway",
    credentialHash: "timer-source-gateway-fixture-hash",
    capabilities: ["discord"],
  })
  const connections = yield* Connections
  yield* connections.configure({
    workspaceId: "workspace",
    connectionId: "discord",
    connectorId: "gateway-1",
    actorIds: ["owner-1"],
    expectedRevision: 0,
  })
})
const settings = {
  workspaceId: "workspace",
  importId: "timer-import",
  sourceId: "timers",
  sessions: [],
  connector: null,
  namespaces: [],
  retained: [],
  timers: [{ plugin: "fixture", name: "original", machineId: "machine-1" }],
  cronMachines: [{ name: "paused", machineId: "machine-1" }],
  cronTimezone: "UTC",
  timerTargets: ["fixture", "cron"].map((plugin) => ({
    machineId: "machine-1",
    plugin,
    sourceThread: "discord:123",
    connectionId: "discord",
    actorId: "owner-1",
  })),
}
const paused = {
  id: "original-job-id",
  name: "paused",
  prompt: "do not run",
  cron: "*/5 * * * *",
  thread: "discord:123",
  enabled: false,
  notify: true,
  owner: "owner-1",
  failures: 3,
  pausedBy: "ThreadGone",
}
const timer = {
  plugin: "fixture",
  name: "original",
  cron: "*/5 * * * *",
  timezone: "UTC",
  thread: "discord:123",
  prompt: "original prompt",
  label: "Original",
  mention: "owner-1",
  next_run: 60000,
}
const text = (job: unknown = paused) =>
  fixture({
    timers: [timer],
    plugin_kv_cron: [
      {
        id: "paused",
        value: new TextEncoder().encode(JSON.stringify(job)),
        value_type: 0,
      },
    ],
  })

it("imports unseen canonical target mappings and retains timer and disabled cron state through gated alarms and eviction", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setup
      const plan = yield* planImport(text(), settings)
      expect(plan.sourceReady).toBe(true)
      const gate = yield* ImportGate
      const identity = {
        workspaceId: plan.settings.workspaceId,
        importId: plan.settings.importId,
        sourceDigest: plan.sourceDigest,
        planDigest: plan.planDigest,
      }
      const target = yield* TimerImportTargets
      expect(
        (yield* target
          .prepare(plan, 0, timerTargetCount(plan))
          .pipe(Effect.flip)).reason,
      ).toBe("Conflict")
      yield* gate.acquire(identity)
      yield* gate.beginActivation(identity)
      yield* target.prepare(plan, 0, timerTargetCount(plan))
      const pool = yield* PoolClients
      expect(
        (yield* pool.timers(targetId("fixture", "original")).inspect())
          .revision,
      ).toBe(0)
      const mappings = plan.timerTargets.length
      yield* target.apply(plan, 0, mappings)
      const store = yield* PluginStore
      const sessions = yield* Sessions
      for (const route of plan.timerTargets) {
        expect((yield* owner(route.target)).connectorId).toBe("gateway-1")
        expect(yield* lookup(route.machineId, route.session.threadId)).toEqual(
          route.target,
        )
        expect((yield* sessions.get(route.session.sessionId)).threadId).toBe(
          route.session.threadId,
        )
        const metadata = yield* store.get({
          scope: {
            _tag: "Machine",
            workspaceId: "workspace",
            machineId: route.machineId,
          },
          plugin: route.plugin,
          key: `native-timer-thread/${route.session.threadId}`,
        })
        expect(
          yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(
            metadata?.value?._tag === "Json" ? metadata.value.content : null,
          ),
        ).toEqual({
          canonical: route.session.threadId,
          source: {
            connection: "discord",
            platform: "discord",
            threadId: "123",
            actorId: "owner-1",
          },
        })
      }
      yield* target.apply(plan, mappings, mappings + 1)
      yield* Effect.promise(() =>
        runDurableObjectAlarm(
          env.ClusterEntity.getByName(
            `10:CloudTimer${targetId("fixture", "original")}`,
          ),
        ),
      )
      const first = yield* pool
        .timers(targetId("fixture", "original"))
        .inspect()
      expect(first.desired).toEqual(plan.timers[0]?.definition)
      expect(first.desired?.run.thread).toMatch(/^chat-thread:/)
      expect(plan.source.sessions).toEqual([])
      expect(first).toMatchObject({
        revision: 1,
        active: null,
        queued: [],
        wakeAt: expect.any(Number),
      })
      yield* target.apply(plan, mappings + 1, timerTargetCount(plan))
      const address = yield* Schema.decodeUnknownEffect(Address)({
        scope: {
          _tag: "Machine",
          workspaceId: plan.settings.workspaceId,
          machineId: "machine-1",
        },
        plugin: "cron",
        key: "paused",
      })
      const record = yield* store.get(address)
      expect(record).toBeNull()
      const cron = yield* CronStore
      const definition = {
        workspaceId: "workspace",
        targetMachineId: P.MachineId.make("machine-1"),
        timezone: "UTC",
        job: paused,
      }
      const imported = yield* cron.applyImport(identity, definition)
      expect(imported).toMatchObject({
        version: 1,
        workspaceId: "workspace",
        name: "paused",
        revision: 1,
        targetMachineId: "machine-1",
        timezone: "UTC",
        job: paused,
      })
      expect(imported.job).toEqual(paused)
      expect(
        yield* pool
          .timers(targetId("cron", "paused#original-job-id"))
          .inspect(),
      ).toMatchObject({ desired: null, active: null, queued: [], wakeAt: null })
      expect(
        (yield* pool.list({ after: null, limit: 16 })).timers.map(
          (entry) => entry.timerId,
        ),
      ).toEqual([targetId("fixture", "original")])
      yield* Effect.promise(() =>
        evictDurableObject(
          env.ClusterEntity.getByName(
            `10:CloudTimer${targetId("fixture", "original")}`,
          ),
        ),
      )
      yield* Effect.promise(() =>
        evictDurableObject(
          env.ClusterEntity.getByName("19:CloudTimerDirectoryworkspace"),
        ),
      )
      yield* target.apply(plan, 0, timerTargetCount(plan))
      expect(
        yield* pool.timers(targetId("fixture", "original")).inspect(),
      ).toMatchObject({
        revision: first.revision,
        ownerMachineId: first.ownerMachineId,
        desired: first.desired,
        active: null,
        queued: [],
      })
      expect((yield* cron.applyImport(identity, definition)).revision).toBe(1)
      expect((yield* gate.status)?.phase).toBe("Activating")
      expect(yield* gate.executionAllowed).toBe(false)
      expect(
        (yield* target.prepare(plan, 0, 33).pipe(Effect.flip)).reason,
      ).toBe("Limit")
      expect(
        yield* cron
          .prepareImport(identity, {
            ...definition,
            job: { ...paused, failures: 4 },
          })
          .pipe(Effect.isFailure),
      ).toBe(true)
    }).pipe(Effect.provide(live)),
  )
})

it("keeps started cron jobs blocked instead of silently rescheduling uncertain work", async () => {
  const data = { ...paused, started: { turn: "uncertain-turn", at: 100 } }
  const plan = await Effect.runPromise(planImport(text(data), settings))
  expect(plan.sourceReady).toBe(false)
  expect(plan.blockers).toContainEqual({
    reason: "CronReconciliation",
    table: "plugin_kv_cron",
    key: "paused/started",
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setup
      const resolved = yield* planImport(text(data), {
        ...settings,
        reconciliations: [
          {
            table: "plugin_kv_cron",
            key: "paused/started",
            disposition: "confirmed-completed",
            evidence: "Owner verified uncertain-turn completed on the source",
          },
        ],
      })
      expect(resolved.sourceReady).toBe(true)
      const gate = yield* ImportGate
      const identity = {
        workspaceId: resolved.settings.workspaceId,
        importId: resolved.settings.importId,
        sourceDigest: resolved.sourceDigest,
        planDigest: resolved.planDigest,
      }
      yield* gate.acquire(identity)
      yield* gate.beginActivation(identity)
      const target = yield* TimerImportTargets
      yield* target.apply(resolved, 0, timerTargetCount(resolved))
      const cron = yield* CronStore
      const record = yield* cron.applyImport(identity, {
        workspaceId: "workspace",
        targetMachineId: P.MachineId.make("machine-1"),
        timezone: "UTC",
        job: data,
      })
      expect(record.job).toEqual(data)
      const pool = yield* PoolClients
      expect(
        (yield* pool
          .timers(targetId("cron", "paused#original-job-id"))
          .inspect()).desired,
      ).toBeNull()
      expect(yield* gate.executionAllowed).toBe(false)
    }).pipe(Effect.provide(live)),
  )
})

it("applies only the requested bounded timer page and resumes without changing saved revisions", async () => {
  const rows = Array.from({ length: 33 }, (_, index) => ({
    ...timer,
    name: `page-${index}`,
    cron: null,
    timezone: null,
  }))
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setup
      const plan = yield* planImport(fixture({ timers: rows }), {
        ...settings,
        timers: rows.map((row) => ({
          plugin: row.plugin,
          name: row.name,
          machineId: "machine-1",
        })),
        cronMachines: [],
        timerTargets: settings.timerTargets.filter(
          (entry) => entry.plugin === "fixture",
        ),
      })
      const gate = yield* ImportGate
      yield* gate.acquire({
        workspaceId: plan.settings.workspaceId,
        importId: plan.settings.importId,
        sourceDigest: plan.sourceDigest,
        planDigest: plan.planDigest,
      })
      const target = yield* TimerImportTargets
      const pool = yield* PoolClients
      yield* target.apply(plan, 0, 32)
      expect(
        (yield* pool.timers(targetId("fixture", "page-32")).inspect()).revision,
      ).toBe(0)
      yield* target.apply(plan, 0, 32)
      expect(
        (yield* pool.timers(targetId("fixture", "page-0")).inspect()).revision,
      ).toBe(1)
      yield* target.apply(plan, 32, timerTargetCount(plan))
      expect(
        yield* pool.timers(targetId("fixture", "page-32")).inspect(),
      ).toMatchObject({
        revision: 1,
        desired: { at: 60000, recurrence: null },
        active: null,
        queued: [],
        wakeAt: expect.any(Number),
      })
      expect(yield* gate.executionAllowed).toBe(false)
    }).pipe(Effect.provide(live)),
  )
}, 30000)

it("restores a queue-only timer lane in original order without dispatching or changing its logical keys", async () => {
  const keys = ["source-run-2", "source-run-1"]
  const source = fixture({
    cluster_messages: keys.map((key) => ({
      request_id: key,
      kind: 0,
      entity_type: "TimerRuns",
      entity_id: "fixture/queue-only",
      tag: "run",
      processed: 0,
      payload: JSON.stringify({
        key,
        plugin: "fixture",
        name: "queue-only",
        thread: "discord:123",
        prompt: key,
        label: "Queued",
      }),
    })),
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setup
      const plan = yield* planImport(source, {
        ...settings,
        timers: [],
        cronMachines: [],
        timerTargets: settings.timerTargets.filter(
          (entry) => entry.plugin === "fixture",
        ),
        queuedTimers: [
          { plugin: "fixture", name: "queue-only", machineId: "machine-1" },
        ],
      })
      expect(plan.sourceReady).toBe(true)
      expect(timerTargetCount(plan)).toBe(2)
      const gate = yield* ImportGate
      yield* gate.acquire({
        workspaceId: plan.settings.workspaceId,
        importId: plan.settings.importId,
        sourceDigest: plan.sourceDigest,
        planDigest: plan.planDigest,
      })
      const target = yield* TimerImportTargets
      yield* target.apply(plan, 0, timerTargetCount(plan))
      const pool = yield* PoolClients
      yield* Effect.promise(() =>
        runDurableObjectAlarm(
          env.ClusterEntity.getByName(
            `10:CloudTimer${targetId("fixture", "queue-only")}`,
          ),
        ),
      )
      const saved = yield* pool
        .timers(targetId("fixture", "queue-only"))
        .inspect()
      expect(saved).toMatchObject({
        revision: 1,
        desired: null,
        active: null,
        wakeAt: expect.any(Number),
      })
      expect(saved.queued.map((entry) => entry.run.key)).toEqual(keys)
      expect(saved.queued.map((entry) => entry.occurrence)).toEqual([
        null,
        null,
      ])
      yield* Effect.promise(() =>
        evictDurableObject(
          env.ClusterEntity.getByName(
            `10:CloudTimer${targetId("fixture", "queue-only")}`,
          ),
        ),
      )
      yield* target.apply(plan, 0, timerTargetCount(plan))
      expect(
        yield* pool.timers(targetId("fixture", "queue-only")).inspect(),
      ).toMatchObject({
        revision: saved.revision,
        desired: null,
        active: null,
        queued: saved.queued,
      })
      expect(yield* gate.executionAllowed).toBe(false)
    }).pipe(Effect.provide(live)),
  )
})

it("references the imported original occurrence without replacing its UUID or reverting a future desired schedule", async () => {
  const key = "timer/fixture/original/60000"
  const source = fixture({
    sessions: [
      {
        id: "original-session",
        thread: "discord:123",
        created_at: 1,
        kind: "thread",
        ended_at: null,
        environment: "{}",
        system: "",
        chunks: "{}",
        generation: 0,
        fingerprint: "original",
        last_message_id: null,
        last_message_at: null,
        tasks: "[]",
      },
    ],
    turns: [
      {
        request_key: key,
        turn_id: "original-uuid",
        session_id: "original-session",
        origin: "plugin",
        origin_plugin: "fixture",
        origin_label: "Original",
        started_at: 1,
        ended_at: null,
        outcome: null,
        failure: null,
        failure_detail: null,
        status_message_id: null,
        starts: 1,
        graceful_cuts: 0,
        model: null,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        context_tokens: 0,
      },
    ],
    timers: [{ ...timer, prompt: "replacement template", next_run: 120000 }],
    cluster_messages: [
      {
        request_id: "source-original-session",
        kind: 0,
        entity_type: "Session",
        entity_id: "discord:123",
        tag: "plugin",
        processed: 0,
        payload: JSON.stringify({
          key,
          connection: "discord",
          plugin: "fixture",
          label: "Original",
          prompt: "original prompt",
          mention: "owner-1",
          timer: { name: "original", scheduledAt: 60000 },
        }),
      },
      {
        request_id: "source-original-timer",
        kind: 0,
        entity_type: "TimerRuns",
        entity_id: "fixture/original",
        tag: "run",
        processed: 0,
        payload: JSON.stringify({
          key,
          plugin: "fixture",
          name: "original",
          thread: "discord:123",
          prompt: "original prompt",
          label: "Original",
          mention: "owner-1",
          scheduledAt: 60000,
        }),
      },
    ],
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setup
      const plan = yield* planImport(source, {
        ...settings,
        cronMachines: [],
        timerTargets: settings.timerTargets.filter(
          (entry) => entry.plugin === "fixture",
        ),
        sessions: [
          {
            sessionId: "original-session",
            machineId: "machine-1",
            connectionId: "discord",
            actorId: "owner-1",
          },
        ],
        connector: {
          connectionId: "discord",
          connectorId: "gateway-1",
          machineId: "machine-1",
        },
        quiescence: {
          confirmedStopped: true,
          stoppedAt: 100,
          evidence: "Source process stopped by owner",
        },
      })
      expect(plan.blockers).toEqual([])
      expect(plan.queuedRuns).toHaveLength(1)
      expect(plan.queuedRuns[0]?.continuation).toBe(true)
      const gate = yield* ImportGate
      const identity = {
        workspaceId: plan.settings.workspaceId,
        importId: plan.settings.importId,
        sourceDigest: plan.sourceDigest,
        planDigest: plan.planDigest,
      }
      yield* gate.acquire(identity)
      yield* gate.beginActivation(identity)
      const targets = yield* TimerImportTargets
      yield* targets.prepare(plan, 0, timerTargetCount(plan))
      expect(
        (yield* targets
          .apply(plan, 0, timerTargetCount(plan))
          .pipe(Effect.flip)).reason,
      ).toBe("Blocked")
      const executionTargets = yield* ExecutionTargets
      let cursor = 0
      while (true) {
        const page = yield* executionTargets.apply(plan, cursor, 32)
        if (page.nextCursor === null) break
        cursor = page.nextCursor
      }
      yield* targets.apply(plan, 0, timerTargetCount(plan))
      const pool = yield* PoolClients
      const state = yield* pool
        .timers(targetId("fixture", "original"))
        .inspect()
      expect(state.desired).toMatchObject({
        at: 120000,
        run: { prompt: "replacement template" },
      })
      expect(state.queued).toEqual([])
      expect(state.active).toMatchObject({
        run: { key, prompt: "original prompt" },
        occurrence: { revision: 1, scheduledAt: 60000 },
      })
      const sessions = yield* Sessions
      expect(
        (yield* sessions.get(P.SessionId.make("original-session"))).threadId,
      ).toBe(state.active?.run.thread)
      yield* targets.apply(plan, 0, timerTargetCount(plan))
      expect(
        (yield* pool.timers(targetId("fixture", "original")).inspect()).queued,
      ).toEqual(state.queued)
      expect(
        (yield* pool.timers(targetId("fixture", "original")).inspect()).active,
      ).toEqual(state.active)
    }).pipe(Effect.provide(live)),
  )
})
