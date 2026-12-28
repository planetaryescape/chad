import { env } from "cloudflare:workers"
import { Effect, Layer, Redacted } from "effect"
import { SELF } from "cloudflare:test"
import { expect, it } from "vitest"
import { D1Binding } from "../src/storage/D1.ts"
import {
  ImportArchive,
  layer as archives,
} from "../src/persistence/ImportArchive.ts"
import {
  PluginStore,
  layer as plugins,
} from "../src/persistence/PluginStore.ts"
import type {
  List as PluginList,
  PluginRecord,
} from "../src/persistence/PluginStore.ts"
import {
  ConnectionStore,
  layer as connections,
} from "../src/persistence/ConnectionStore.ts"
import { layer as workspace } from "../src/workspace/D1WorkspaceStore.ts"
import { WorkspaceStore } from "../src/workspace/WorkspaceStore.ts"
import { ImportInvalid } from "../src/import/Envelope.ts"
import type { Cell } from "../src/import/Envelope.ts"
import { planImport } from "../src/import/Plan.ts"
import { prepareNativePagedImport } from "../src/import/Prepared.ts"
import { nativeTargets } from "../src/import/NativeTargets.ts"
import { gateLayer, ImportGate } from "../src/import/Gate.ts"
import { executionTargets } from "../src/import/ExecutionTargets.ts"
import { timerTargets } from "../src/import/TimerTargets.ts"
import {
  WorkspaceImportTargets,
  workspaceTargets,
} from "../src/import/WorkspaceTargets.ts"
import { noticeTargets } from "../src/import/ImportNotices.ts"
import { layer as pool } from "../src/entities/PoolClients.ts"
import { Notices, layer as noticesService } from "../src/persistence/Notices.ts"
import * as Persistence from "../src/persistence/Model.ts"
import { loadReceipt, makeReceipt } from "../src/import/Receipt.ts"
import { layer as cronStore } from "../src/cron/Store.ts"
import { layer as cronThreadAssignment } from "../src/entities/CronThreadAssignmentD1.ts"
import {
  activateImport,
  ImportAuthorization,
  ApplicationImportTargets,
  ImportTargets,
  stageImport,
} from "../src/import/Writer.ts"

type Value = null | string | number | Uint8Array
type Row = Readonly<Record<string, Value>>
function cell(value: Value): Cell {
  if (value === null) return { type: "null" }
  if (typeof value === "string") return { type: "text", value }
  if (typeof value === "number")
    return { type: "integer", value: String(value) }
  return {
    type: "blob",
    value: Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join(
      "",
    ),
  }
}
function fixture(data: Readonly<Record<string, ReadonlyArray<Row>>>) {
  const tables = Object.entries(data).map(([name, rows]) => {
    const columns = Object.keys(rows[0] ?? {})
    const records = rows.map((row) =>
      columns.map((column) => {
        const value = row[column]
        if (value === undefined) throw new Error("Fixture cell missing")
        return cell(value)
      }),
    )
    return {
      name,
      columns,
      records,
      rowCount: rows.length,
      recordBytes: records.reduce(
        (sum, row) =>
          sum + new TextEncoder().encode(JSON.stringify(row)).byteLength,
        0,
      ),
    }
  })
  return JSON.stringify({
    format: "chad-sqlite-export",
    version: 1,
    provenance: {
      sourceFile: "disposable.sqlite",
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
const settings = {
  workspaceId: "workspace",
  importId: "import-fixture",
  sourceId: "fixture",
  sessions: [],
  timers: [],
  connector: null,
  namespaces: [],
  retained: [],
}
const session = {
  id: "session-1",
  thread: "thread-1",
  created_at: 1,
  kind: "thread",
  ended_at: null,
  environment: JSON.stringify({ cwd: "/fixture" }),
  system: "system",
  chunks: JSON.stringify({ fixture: "seen" }),
  generation: 3,
  fingerprint: "fingerprint",
  last_message_id: "message-2",
  last_message_at: 2,
  tasks: "[]",
}
const turn = {
  request_key: "request-1",
  turn_id: "turn-1",
  session_id: "session-1",
  origin: "message",
  origin_plugin: null,
  origin_label: null,
  started_at: 1,
  ended_at: null,
  outcome: null,
  failure: null,
  failure_detail: null,
  status_message_id: "status-1",
  starts: 2,
  graceful_cuts: 1,
  model: "fixture",
  input_tokens: 7,
  output_tokens: 3,
  cache_read_tokens: 2,
  cache_write_tokens: 1,
  context_tokens: 11,
}
const message = (text: string) =>
  JSON.stringify({
    role: "user",
    content: [{ type: "text", text }],
  })
const kv = (id: string, value: unknown) => ({
  id,
  value: new TextEncoder().encode(JSON.stringify(value)),
  value_type: 0,
})
const live = Layer.mergeAll(
  archives,
  plugins,
  connections,
  workspace,
  noticesService.pipe(Layer.provide(connections)),
).pipe(Layer.provide(Layer.succeed(D1Binding, env.DB)))
const gated = gateLayer.pipe(
  Layer.provideMerge(live),
  Layer.provideMerge(Layer.succeed(D1Binding, env.DB)),
)
const adapters = Layer.mergeAll(
  executionTargets,
  timerTargets,
  workspaceTargets,
  noticeTargets,
).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      gated,
      pool(SELF, Redacted.make("entities-proof")),
      cronStore.pipe(
        Layer.provide(cronThreadAssignment),
        Layer.provide(Layer.succeed(D1Binding, env.DB)),
      ),
      Layer.succeed(D1Binding, env.DB),
    ),
  ),
)
const app = Layer.merge(
  nativeTargets.pipe(Layer.provideMerge(adapters)),
  Layer.succeed(ImportAuthorization, { authorize: () => Effect.void }),
)
const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | ImportAuthorization
    | ImportArchive
    | PluginStore
    | ImportTargets
    | ApplicationImportTargets
    | WorkspaceStore
    | WorkspaceImportTargets
    | ConnectionStore
    | ImportGate
    | Notices
  >,
) => Effect.runPromise(effect.pipe(Effect.provide(app)))

it("archives explicitly selected proof sessions without losing source rows or creating cloud conversations", async () => {
  const text = fixture({
    sessions: [
      { ...session, thread: "discord:thread-1" },
      { ...session, id: "proof", thread: "coding-proof:thread" },
    ],
    session_messages: [
      { seq: 1, session_id: session.id, message: message("live history") },
      {
        seq: 2,
        session_id: "proof",
        message: message("archived proof history"),
      },
    ],
    turns: [
      { ...turn, ended_at: 2, outcome: "answered" },
      {
        ...turn,
        request_key: "proof-request",
        turn_id: "proof-turn",
        session_id: "proof",
        ended_at: 2,
        outcome: "answered",
      },
    ],
    prompts: [
      { request_key: turn.request_key, session_id: session.id },
      { request_key: "proof-request", session_id: "proof" },
    ],
    steers: [{ request_key: "proof-steer", turn_id: "proof-turn" }],
    commands: [
      { event_key: "proof-command", thread: "coding-proof:thread", ran_at: 1 },
    ],
    session_updates: [
      {
        session_id: "proof",
        seq: 1,
        turn_id: "proof-turn",
        outcome: "answered",
        failure: null,
        notice_key: null,
        text: "proof result",
      },
    ],
    cluster_locks: [],
  })
  const chosen = {
    ...settings,
    sessions: [
      {
        sessionId: session.id,
        machineId: "machine-1",
        connectionId: "discord",
        actorId: "owner",
      },
    ],
    archivedSessions: [
      {
        sessionId: "proof",
        evidence: "Owner approved archive-only proof retention",
      },
    ],
  }
  await env.DB.prepare(
    `INSERT INTO execution_machines
    (machine_id,name,capabilities,credential_hash,presence,last_seen_at)
    VALUES ('machine-1','Fixture','[]','sha256:fixture','ContactLost',1)`,
  ).run()
  await env.DB.prepare(
    "INSERT INTO persistence_connection_owners (workspace_id,connection_id,connector_id) VALUES ('workspace','discord','machine-1')",
  ).run()
  await env.DB.prepare(
    "INSERT INTO connection_policies (workspace_id,connection_id,actor_ids,revision) VALUES ('workspace','discord','[\"owner\"]',1)",
  ).run()
  await run(
    Effect.gen(function* () {
      const plan = yield* planImport(text, chosen)
      expect(plan.sourceReady).toBe(true)
      expect(plan.source.sessions.map((entry) => entry.id)).toEqual([
        session.id,
      ])
      expect(plan.source.steers).toEqual([])
      expect(
        plan.historicalTables.reduce((sum, entry) => sum + entry.rows, 0),
      ).toBe(7)
      const missingEmpty = {
        ...plan,
        historicalTables: plan.historicalTables.map((entry) =>
          entry.table === "cluster_locks"
            ? { table: "unknown-empty", rows: 0 }
            : entry,
        ),
      }
      expect(
        (yield* makeReceipt(missingEmpty, {
          sourceDigest: plan.sourceDigest,
          planDigest: plan.planDigest,
          operationalTables: missingEmpty.operationalTables,
        }).pipe(Effect.flip)).reason,
      ).toBe("Classification")
      expect(
        (yield* prepareNativePagedImport(text, chosen).pipe(Effect.flip))
          .reason,
      ).toBe("Classification")
      for (const archivedSessions of [
        [{ sessionId: "missing", evidence: "Invalid fixture" }],
        [...chosen.archivedSessions, ...chosen.archivedSessions],
      ]) {
        expect(
          (yield* planImport(text, { ...chosen, archivedSessions }).pipe(
            Effect.flip,
          )).reason,
        ).toBe("Classification")
      }
      const busy = fixture({
        sessions: [
          {
            ...session,
            tasks: JSON.stringify([{ id: "running", kind: "process" }]),
          },
        ],
      })
      expect(
        (yield* planImport(busy, {
          ...settings,
          archivedSessions: [
            {
              sessionId: session.id,
              evidence: "Cannot discard active resources",
            },
          ],
        }).pipe(Effect.flip)).reason,
      ).toBe("Classification")
      const input = {
        text,
        settings: chosen,
        expectedPlanDigest: plan.planDigest,
      }
      let staged = yield* stageImport(input)
      for (let count = 0; staged.nextCursor !== null && count < 100; count++)
        staged = yield* stageImport({ ...input, cursor: staged.nextCursor })
      expect(staged.state).toBe("Staged")
      const archive = yield* ImportArchive
      const page = yield* archive.exportPage({
        workspaceId: settings.workspaceId,
        importId: settings.importId,
        sourceStore: "sqlite-envelope",
        limit: 50,
      })
      const restored = page.items
        .map((record) => {
          if (record.payload._tag !== "Bytes")
            throw new Error("Expected archived source")
          return atob(record.payload.base64)
        })
        .join("")
      expect(
        new TextDecoder().decode(
          Uint8Array.from(restored, (character) => character.charCodeAt(0)),
        ),
      ).toBe(text)
      let activated = yield* activateImport(input)
      for (let count = 0; activated.nextCursor !== null && count < 100; count++)
        activated = yield* activateImport(input)
      expect(activated.state).toBe("Activated")
      expect(activated.receipt).toMatchObject({
        historicalSourceRows: 7,
        operationalSourceRows: 4,
        tableCount: 8,
        archiveVerified: true,
      })
      expect(
        yield* loadReceipt({
          workspaceId: settings.workspaceId,
          importId: settings.importId,
        }),
      ).toEqual(activated.receipt)
      expect((yield* (yield* ImportGate).status)?.phase).toBe("CompletePaused")
    }),
  )
  const sessions = await env.DB.prepare(
    "SELECT session_id FROM execution_sessions",
  ).all()
  expect(sessions.results).toEqual([{ session_id: session.id }])
})

it("decodes all current application rows without reexecuting unresolved work", async () => {
  const text = fixture({
    sessions: [session],
    session_messages: [
      { seq: 2, session_id: "session-1", message: message("second") },
      { seq: 1, session_id: "session-1", message: message("first") },
    ],
    turns: [turn],
    steers: [{ request_key: "steer-1", turn_id: "turn-1" }],
    prompts: [{ request_key: "request-1", session_id: "session-1" }],
    commands: [{ event_key: "command-1", thread: "thread-1", ran_at: 1 }],
    session_updates: [
      {
        session_id: "session-1",
        seq: 1,
        turn_id: "turn-1",
        outcome: null,
        failure: null,
        notice_key: null,
        text: "pending context",
      },
    ],
    notices: [
      {
        key: "notice",
        last_sent_at: null,
        holds: 1,
        recorded_at: 1,
        text: "pending notice",
        delivered: 0,
      },
    ],
    timers: [
      {
        plugin: "cron",
        name: "job",
        cron: "*/5 * * * *",
        timezone: "UTC",
        thread: "thread-1",
        prompt: "fixture",
        label: "job",
        mention: null,
        next_run: 60000,
      },
    ],
    core_discord_shards: [
      kv("dfx-shard-state-0-1", {
        resumeUrl: "wss://gateway.discord.gg",
        sequence: 12,
        sessionId: "resume",
      }),
    ],
  })
  const plan = await Effect.runPromise(
    planImport(text, {
      ...settings,
      sessions: [{ sessionId: "session-1", machineId: "machine-1" }],
      timers: [{ plugin: "cron", name: "job", machineId: "machine-1" }],
      connector: {
        connectionId: "discord",
        connectorId: "desktop",
        machineId: "machine-1",
      },
    }),
  )
  expect(plan.source.turns[0]).toMatchObject({
    starts: 2,
    graceful_cuts: 1,
    input_tokens: 7,
  })
  expect(plan.sessions[0]?.context.history).toEqual([
    JSON.parse(message("first")),
    JSON.parse(message("second")),
  ])
  expect(plan.timers[0]?.definition?.run.machineId).toBe("machine-1")
  expect(plan.timers[0]?.definition?.run.key).toBe("timer/cron/job/60000")
  expect(plan.connections[0]?.shardId).toBe("dfx-shard-state-0-1")
  expect(plan.operationalTables).toHaveLength(10)
  expect(plan.sourceReady).toBe(false)
  expect(plan.blockers.map((blocker) => blocker.reason)).toEqual(
    expect.arrayContaining(["PendingNotice", "UnresolvedTurn"]),
  )
  const result = await run(
    activateImport({
      text,
      settings: plan.settings,
      expectedPlanDigest: plan.planDigest,
    }).pipe(Effect.flip),
  )
  expect(result.reason).toBe("Blocked")
})

it("refuses unknown namespaces, corrupt JSON, duplicate keys and missing machine assignment", async () => {
  const unknown = fixture({ unknown_table: [{ id: "one" }] })
  expect(
    (await Effect.runPromise(planImport(unknown, settings).pipe(Effect.flip)))
      .reason,
  ).toBe("Classification")
  for (const data of [
    { sessions: [{ ...session, tasks: "{" }] },
    { sessions: [session, session] },
    {
      effect_sql_migrations: [
        {
          migration_id: 6,
          name: "future_schema",
          created_at: "2026-12-18 00:00:00",
        },
      ],
    },
    {
      sessions: [session],
      session_messages: [
        {
          seq: 1,
          session_id: "session-1",
          message: JSON.stringify({ role: "invalid" }),
        },
      ],
    },
  ]) {
    expect(
      (
        await Effect.runPromise(
          planImport(fixture(data), settings).pipe(Effect.flip),
        )
      ).reason,
    ).toBe("SourceSchema")
  }
  const plan = await Effect.runPromise(
    planImport(fixture({ sessions: [session] }), settings),
  )
  expect(plan.blockers).toContainEqual({
    reason: "MachineAssignment",
    table: "sessions",
    key: "session-1",
  })
})

it("requires source-bound authorization, stages restartable private chunks, then imports verified workspace records", async () => {
  const tasks = Array.from({ length: 10 }, (_, index) => ({
    id: `task-${index}`,
    title: `Task ${index}`,
    description: "x".repeat(8000),
    project: null,
    priority: 1,
    status: "done",
    revision: 7,
    createdAt: 1,
    updatedAt: 2,
    sources: [],
  }))
  const text = fixture({
    plugin_kv_todos: [kv("workspace", { version: 1, tasks })],
  })
  const plan = await Effect.runPromise(planImport(text, settings))
  const input = { text, settings, expectedPlanDigest: plan.planDigest }
  await run(
    Effect.gen(function* () {
      const denied = yield* stageImport(input).pipe(
        Effect.provideService(ImportAuthorization, {
          authorize: () =>
            Effect.fail(new ImportInvalid({ reason: "Authorization" })),
        }),
        Effect.flip,
      )
      expect(denied.reason).toBe("Authorization")
      const archive = yield* ImportArchive
      expect(
        (yield* archive
          .source({
            workspaceId: settings.workspaceId,
            importId: settings.importId,
          })
          .pipe(Effect.flip)).reason,
      ).toBe("not_found")
      let staged = yield* stageImport({ ...input, batchSize: 2, cursor: 0 })
      expect(staged.state).toBe("Staging")
      expect(staged.completedRecords).toBe(2)
      expect((yield* activateImport(input).pipe(Effect.flip)).reason).toBe(
        "Conflict",
      )
      expect(
        (yield* stageImport({ ...input, batchSize: 2, cursor: 0 })).nextCursor,
      ).toBe(2)
      while (staged.nextCursor !== null) {
        staged = yield* stageImport({
          ...input,
          batchSize: 2,
          cursor: staged.nextCursor,
        })
      }
      expect(staged.state).toBe("Staged")
      expect(staged.operationalMigrationComplete).toBe(false)
      expect(staged.sourceChunks).toBeGreaterThan(1)
      expect((yield* stageImport(input)).sourceChunks).toBe(staged.sourceChunks)
      const store = yield* WorkspaceStore
      expect((yield* store.read).tasks).toEqual([])
      yield* Effect.promise(() =>
        env.DB.prepare(
          `INSERT INTO workspace_tasks
          (id, title, description, project, priority, status, revision, sources, created_at, updated_at, authored_by, handoff)
          VALUES (?, ?, ?, NULL, 1, 'done', 7, '[]', 1, 2, 'agent', 'needs_human')`,
        )
          .bind("task-0", "Task 0", "x".repeat(8000))
          .run(),
      )
      const workspaceImport = yield* WorkspaceImportTargets
      yield* workspaceImport.prepare(plan)
      yield* Effect.promise(() =>
        env.DB.prepare(
          "UPDATE workspace_tasks SET authored_by = 'bogus' WHERE id = 'task-0'",
        ).run(),
      )
      expect(
        (yield* workspaceImport.prepare(plan).pipe(Effect.flip)).reason,
      ).toBe("Conflict")
      yield* Effect.promise(() =>
        env.DB.prepare(
          "UPDATE workspace_tasks SET authored_by = 'agent', handoff = 'bogus' WHERE id = 'task-0'",
        ).run(),
      )
      expect(
        (yield* workspaceImport.prepare(plan).pipe(Effect.flip)).reason,
      ).toBe("Conflict")
      yield* Effect.promise(() =>
        env.DB.prepare(
          "UPDATE workspace_tasks SET handoff = 'needs_human' WHERE id = 'task-0'",
        ).run(),
      )
      const page = yield* archive.exportPage({
        workspaceId: settings.workspaceId,
        importId: settings.importId,
        sourceStore: "sqlite-envelope",
        limit: 50,
      })
      let binary = ""
      for (const record of page.items) {
        expect(
          new TextEncoder().encode(JSON.stringify(record)).byteLength,
        ).toBeLessThanOrEqual(65536)
        if (record.payload._tag !== "Bytes")
          throw new Error("Expected archive bytes")
        binary += atob(record.payload.base64)
      }
      const restored = new TextDecoder().decode(
        Uint8Array.from(binary, (character) => character.charCodeAt(0)),
      )
      expect(restored).toBe(text)
      expect((yield* activateImport(input)).state).toBe("Activated")
      const metadata = yield* Effect.promise(() =>
        env.DB.prepare(
          "SELECT authored_by, handoff FROM workspace_tasks WHERE id = 'task-0'",
        ).first(),
      )
      expect(metadata).toMatchObject({
        authored_by: "agent",
        handoff: "needs_human",
      })
      expect((yield* store.read).tasks).toEqual(
        tasks.map((task) => ({ ...task, due: null, repeat: null })),
      )
      yield* activateImport(input)
      expect(
        yield* Effect.promise(() =>
          env.DB.prepare(
            "SELECT authored_by, handoff FROM workspace_tasks WHERE id = 'task-0'",
          ).first(),
        ),
      ).toMatchObject({ authored_by: "agent", handoff: "needs_human" })
      expect((yield* store.read).tasks.map((task) => task.revision)).toEqual(
        Array(10).fill(7),
      )
      const beforeEdit = yield* store.read
      yield* store.commit(beforeEdit, {
        ...beforeEdit,
        revision: beforeEdit.revision + 1,
        tasks: beforeEdit.tasks.map((task, index) =>
          index === 0
            ? {
                ...task,
                title: "Edited after import",
                revision: task.revision + 1,
              }
            : task,
        ),
      })
      yield* activateImport(input)
      expect((yield* store.read).tasks[0]).toMatchObject({
        title: "Edited after import",
        revision: 8,
      })
      const changed = {
        ...input,
        text: text.replace("disposable.sqlite", "different.sqlite"),
      }
      expect((yield* stageImport(changed).pipe(Effect.flip)).reason).toBe(
        "Conflict",
      )
    }),
  )
})

it("stages typed sessions but refuses activation without an explicit connector assignment", async () => {
  const text = fixture({ sessions: [{ ...session, ended_at: 2 }] })
  const chosen = {
    ...settings,
    sessions: [{ sessionId: "session-1", machineId: "machine-1" }],
  }
  const plan = await Effect.runPromise(planImport(text, chosen))
  await run(
    Effect.gen(function* () {
      const input = {
        text,
        settings: chosen,
        expectedPlanDigest: plan.planDigest,
      }
      yield* stageImport(input)
      const failure = yield* activateImport(input).pipe(Effect.flip)
      expect(failure.reason).toBe("Blocked")
    }),
  )
})

it("imports validated Discord state through its connection owner and keeps scoped plugin bytes unchanged", async () => {
  const text = fixture({
    plugin_kv_fixture: [
      { id: "binary", value: Uint8Array.from([0, 255, 128]), value_type: 1 },
      {
        id: "text",
        value: new TextEncoder().encode("private fixture \u0000 text"),
        value_type: 0,
      },
    ],
    core_discord_shards: [
      kv("dfx-shard-state-0-1", {
        resumeUrl: "wss://gateway.discord.gg",
        sequence: 12,
        sessionId: "resume-session",
      }),
    ],
  })
  const chosen = {
    ...settings,
    connector: {
      connectionId: "discord",
      connectorId: "connector",
      machineId: "machine-1",
    },
    namespaces: [
      {
        table: "plugin_kv_fixture",
        expectedSql: 'CREATE TABLE "plugin_kv_fixture" (id, value, value_type)',
        plugin: "fixture",
        scope: {
          _tag: "Machine",
          workspaceId: "workspace",
          machineId: "machine-1",
        },
      },
    ],
  }
  const plan = await Effect.runPromise(planImport(text, chosen))
  await run(
    Effect.gen(function* () {
      const input = {
        text,
        settings: chosen,
        expectedPlanDigest: plan.planDigest,
      }
      yield* stageImport(input)
      yield* activateImport(input)
      yield* activateImport(input)
      const store = yield* PluginStore
      const address = {
        scope: {
          _tag: "Machine",
          workspaceId: "workspace",
          machineId: "machine-1",
        },
        plugin: "fixture",
      }
      const parsedScope = plan.scoped[0]?.scope
      if (!parsedScope) throw new Error("Fixture scope missing")
      expect(
        (yield* store.get({ ...address, scope: parsedScope, key: "binary" }))
          ?.value,
      ).toEqual({ _tag: "Bytes", base64: "AP+A" })
      expect(
        (yield* store.get({ ...address, scope: parsedScope, key: "text" }))
          ?.value,
      ).toEqual({ _tag: "Json", content: "private fixture \u0000 text" })
      const connector = yield* ConnectionStore
      const observed = yield* connector.get(
        { workspaceId: "workspace", connectorId: "connector" },
        { connectionId: "discord", shardId: "dfx-shard-state-0-1" },
      )
      expect(observed?.revision).toBe(1)
      expect(observed?.resume).toEqual({
        _tag: "Json",
        content: {
          resumeUrl: "wss://gateway.discord.gg",
          sequence: 12,
          sessionId: "resume-session",
        },
      })
    }),
  )
})

it("decodes cron jobs with explicit timezone and machine choices without silently arming them", async () => {
  const job = {
    name: "review",
    id: "job-identity",
    prompt: "fixture prompt",
    cron: "*/5 * * * *",
    thread: "discord:123",
    enabled: false,
    notify: true,
    failures: 2,
    pausedBy: "fixture pause",
  }
  const text = fixture({ plugin_kv_cron: [kv("review", job)] })
  const blocked = await Effect.runPromise(planImport(text, settings))
  expect(blocked.blockers.map((entry) => entry.reason).sort()).toEqual([
    "CronTimezone",
    "MachineAssignment",
  ])
  const chosen = {
    ...settings,
    cronTimezone: "UTC",
    cronMachines: [{ name: "review", machineId: "machine-1" }],
    connector: {
      connectionId: "discord",
      connectorId: "machine-1",
      machineId: "machine-1",
    },
    timerTargets: [
      {
        machineId: "machine-1",
        plugin: "cron",
        sourceThread: job.thread,
        connectionId: "discord",
        actorId: "owner",
      },
    ],
  }
  await env.DB.prepare(
    `INSERT INTO execution_machines
    (machine_id,name,capabilities,credential_hash,presence,last_seen_at)
    VALUES ('machine-1','Fixture','["fixture","cron"]','sha256:fixture','ContactLost',1)`,
  ).run()
  await env.DB.prepare(
    "INSERT INTO persistence_connection_owners (workspace_id,connection_id,connector_id) VALUES ('workspace','discord','machine-1')",
  ).run()
  await env.DB.prepare(
    "INSERT INTO connection_policies (workspace_id,connection_id,actor_ids,revision) VALUES ('workspace','discord','[\"owner\"]',1)",
  ).run()
  const plan = await Effect.runPromise(planImport(text, chosen))
  expect(plan.cronJobs[0]).toMatchObject({
    source: job,
    timerName: "review#job-identity",
    machineId: "machine-1",
    timezone: "UTC",
  })
  expect(plan.cronJobs[0]?.workspaceRecord).toEqual({
    version: 1,
    workspaceId: settings.workspaceId,
    name: job.name,
    targetMachineId: "machine-1",
    timezone: "UTC",
    job,
  })
  await run(
    Effect.gen(function* () {
      const input = {
        text,
        settings: chosen,
        expectedPlanDigest: plan.planDigest,
      }
      yield* stageImport(input)
      const activated = yield* activateImport(input)
      expect(activated.state).toBe("Activated")
      expect((yield* activateImport(input)).receipt?.receiptId).toBe(
        activated.receipt?.receiptId,
      )
      expect((yield* (yield* ImportGate).status)?.phase).toBe("CompletePaused")
    }),
  )
})

it("activates scoped records across durable bounded batches without changing revisions on replay", async () => {
  const text = fixture({
    plugin_kv_paged: Array.from({ length: 40 }, (_, index) => ({
      id: `key-${String(index).padStart(2, "0")}`,
      value: new TextEncoder().encode(`value-${index}`),
      value_type: 0,
    })),
  })
  const chosen = {
    ...settings,
    namespaces: [
      {
        table: "plugin_kv_paged",
        expectedSql: 'CREATE TABLE "plugin_kv_paged" (id, value, value_type)',
        plugin: "paged",
        scope: {
          _tag: "Machine",
          workspaceId: "workspace",
          machineId: "machine-1",
        },
      },
    ],
  }
  const plan = await Effect.runPromise(planImport(text, chosen))
  await run(
    Effect.gen(function* () {
      const input = {
        text,
        settings: chosen,
        expectedPlanDigest: plan.planDigest,
      }
      yield* stageImport(input)
      const first = yield* activateImport(input)
      expect(first).toMatchObject({ state: "Activating", nextCursor: 32 })
      expect((yield* activateImport(input)).state).toBe("Activated")
      expect((yield* activateImport(input)).state).toBe("Activated")
      const store = yield* PluginStore
      const scope = plan.scoped[0]?.scope
      if (!scope) throw new Error("Fixture scope missing")
      let after: string | null = null
      const keys: Array<string> = []
      do {
        const address = { scope, plugin: "paged", limit: 10 }
        const request: typeof PluginList.Type =
          after === null ? address : { ...address, after }
        const page: {
          readonly items: ReadonlyArray<PluginRecord>
          readonly next: string | null
        } = yield* store.list(request)
        for (const record of page.items) {
          expect(record.revision).toBe(1)
          keys.push(record.key)
        }
        after = page.next
      } while (after !== null)
      expect(keys).toEqual(
        Array.from(
          { length: 40 },
          (_, index) => `key-${String(index).padStart(2, "0")}`,
        ),
      )
    }),
  )
})

it("publishes quiescent application state with a complete idempotent receipt and keeps execution paused", async () => {
  const sourceSession = { ...session, thread: "discord:thread-1", ended_at: 3 }
  const text = fixture({
    sessions: [sourceSession],
    session_messages: [
      { seq: 1, session_id: session.id, message: message("preserved history") },
    ],
    turns: [{ ...turn, ended_at: 2, outcome: "answered" }],
    prompts: [{ request_key: turn.request_key, session_id: session.id }],
    steers: [{ request_key: "steer-1", turn_id: turn.turn_id }],
    commands: [
      { event_key: "command-1", thread: sourceSession.thread, ran_at: 1 },
    ],
    session_updates: [
      {
        session_id: session.id,
        seq: 1,
        turn_id: null,
        outcome: null,
        failure: null,
        notice_key: "notice",
        text: "already delivered notice",
      },
    ],
    notices: [
      {
        key: "notice",
        last_sent_at: 2,
        holds: 1,
        recorded_at: 1,
        text: "already delivered notice",
        delivered: 1,
      },
      {
        key: "completed",
        last_sent_at: null,
        holds: 1,
        recorded_at: null,
        text: "uncertain source post",
        delivered: 0,
      },
      {
        key: "cancelled",
        last_sent_at: null,
        holds: 1,
        recorded_at: null,
        text: "cancelled source post",
        delivered: 0,
      },
      ...Array.from({ length: 64 }, (_, index) => ({
        key: `delivered-${index}`,
        last_sent_at: 2,
        holds: 1,
        recorded_at: 1,
        text: "Previously delivered",
        delivered: 1,
      })),
    ],
    plugin_kv_fixture: [kv("settings", { preserved: true })],
    plugin_kv_todos: [
      kv("workspace", {
        version: 1,
        tasks: [
          {
            id: "task",
            title: "Preserved task",
            description: "",
            project: null,
            priority: 1,
            status: "todo",
            revision: 4,
            createdAt: 1,
            updatedAt: 2,
            sources: [],
          },
        ],
      }),
    ],
    timers: [
      {
        plugin: "fixture",
        name: "timer",
        cron: null,
        timezone: null,
        thread: sourceSession.thread,
        prompt: "future work",
        label: "preserved timer",
        mention: null,
        next_run: 60000,
      },
    ],
  })
  const chosen = {
    ...settings,
    sessions: [
      {
        sessionId: session.id,
        machineId: "machine-1",
        connectionId: "discord",
        actorId: "owner",
      },
    ],
    timers: [{ plugin: "fixture", name: "timer", machineId: "machine-1" }],
    timerTargets: [
      {
        machineId: "machine-1",
        plugin: "fixture",
        sourceThread: sourceSession.thread,
        connectionId: "discord",
        actorId: "owner",
      },
    ],
    notices: [
      "notice",
      "completed",
      "cancelled",
      ...Array.from({ length: 64 }, (_, index) => `delivered-${index}`),
    ].map((key) => ({
      key,
      machineId: "machine-1",
      connectionId: "discord",
      threadId: "thread-1",
      direct: false,
    })),
    reconciliations: [
      {
        table: "notices",
        key: "completed",
        disposition: "confirmed-completed",
        evidence: "Owner verified the source post",
      },
      {
        table: "notices",
        key: "cancelled",
        disposition: "confirmed-cancelled",
        evidence: "Owner cancelled the source post",
      },
    ],
    namespaces: [
      {
        table: "plugin_kv_fixture",
        expectedSql: 'CREATE TABLE "plugin_kv_fixture" (id, value, value_type)',
        plugin: "fixture",
        scope: {
          _tag: "Machine",
          workspaceId: "workspace",
          machineId: "machine-1",
        },
      },
    ],
  }
  const plan = await Effect.runPromise(planImport(text, chosen))
  expect(plan.blockers).toEqual([])
  await env.DB.prepare(
    `INSERT INTO execution_machines
    (machine_id,name,capabilities,credential_hash,presence,last_seen_at)
    VALUES ('machine-1','Fixture','["fixture","cron"]','sha256:fixture','ContactLost',1)`,
  ).run()
  await env.DB.prepare(
    "INSERT INTO persistence_connection_owners (workspace_id,connection_id,connector_id) VALUES ('workspace','discord','machine-1')",
  ).run()
  await env.DB.prepare(
    "INSERT INTO connection_policies (workspace_id,connection_id,actor_ids,revision) VALUES ('workspace','discord','[\"owner\"]',1)",
  ).run()
  await run(
    Effect.gen(function* () {
      const input = {
        text,
        settings: chosen,
        expectedPlanDigest: plan.planDigest,
      }
      let staged = yield* stageImport(input)
      while (staged.nextCursor !== null)
        staged = yield* stageImport({ ...input, cursor: staged.nextCursor })
      let activated = yield* activateImport(input)
      let calls = 1
      while (activated.nextCursor !== null && calls < 100) {
        expect((yield* (yield* ImportGate).status)?.phase).toBe("Activating")
        activated = yield* activateImport(input)
        calls++
      }
      expect(activated.state).toBe("Activated")
      expect(activated.receipt).toMatchObject({
        operationalMigrationComplete: true,
        archiveVerified: true,
        operationalSourceRows: plan.operationalTables.reduce(
          (sum, table) => sum + table.rows,
          0,
        ),
      })
      expect((yield* activateImport(input)).receipt?.receiptId).toBe(
        activated.receipt?.receiptId,
      )
      expect((yield* (yield* ImportGate).status)?.phase).toBe("CompletePaused")
      expect(yield* (yield* ImportGate).executionAllowed).toBe(false)
      const service = yield* Notices
      const scope = yield* Persistence.decode(Persistence.Scope, {
        _tag: "Machine",
        workspaceId: "workspace",
        machineId: "machine-1",
      })
      const completed = yield* service.get(
        { workspaceId: "workspace", connectorId: "machine-1" },
        {
          scope,
          key: "completed",
          connectionId: "discord",
        },
      )
      expect(completed?.delivery).toMatchObject({
        _tag: "Observed",
        result: "Delivered",
        evidence: `import:${plan.planDigest}`,
        historicalTimestampUnknown: true,
      })
      expect(completed?.lastSentAt).toBeNull()
      expect(completed?.recordedAt).toBeNull()
      const cancelled = yield* service.get(
        { workspaceId: "workspace", connectorId: "machine-1" },
        {
          scope,
          key: "cancelled",
          connectionId: "discord",
        },
      )
      expect(cancelled?.holds).toBe(false)
      expect(cancelled?.recordedAt).toBeNull()
    }),
  )
  const sessions = await env.DB.prepare(
    "SELECT session_id,ended FROM execution_sessions",
  ).all()
  expect(sessions.results).toHaveLength(2)
  expect(sessions.results).toContainEqual({ session_id: session.id, ended: 1 })
  expect(sessions.results).toContainEqual({
    session_id: plan.timerTargets[0]?.session.sessionId,
    ended: 0,
  })
  const notices = await env.DB.prepare(
    "SELECT key,phase FROM persistence_notices WHERE key IN ('notice','completed','cancelled') ORDER BY key",
  ).all()
  expect(notices.results).toEqual([
    { key: "cancelled", phase: "Suppressed" },
    { key: "completed", phase: "Delivered" },
    { key: "notice", phase: "Suppressed" },
  ])
  const updates = await env.DB.prepare(
    "SELECT consumed_by FROM import_execution_updates",
  ).all()
  expect(updates.results).toEqual([
    { consumed_by: `import-history:${plan.planDigest}` },
  ])
})

it("restores more than 700 workspace entities in bounded resumable pages", async () => {
  const tasks = Array.from({ length: 360 }, (_, index) => ({
    id: `task-${index}`,
    title: `Task ${index}`,
    description: "",
    project: null,
    priority: 1,
    status: "todo",
    revision: 5,
    createdAt: 1,
    updatedAt: 2,
    sources: [],
  }))
  const notes = Array.from({ length: 360 }, (_, index) => ({
    id: `note-${index}`,
    title: `Note ${index}`,
    body: "Preserved",
    project: null,
    state: "active",
    revision: 6,
    createdAt: 1,
    updatedAt: 2,
  }))
  const text = fixture({
    plugin_kv_todos: [
      kv("workspace", { version: 1, tasks }),
      kv("notes.workspace", { version: 1, notes }),
    ],
  })
  const plan = await Effect.runPromise(planImport(text, settings))
  await run(
    Effect.gen(function* () {
      const input = { text, settings, expectedPlanDigest: plan.planDigest }
      let staged = yield* stageImport(input)
      while (staged.nextCursor !== null)
        staged = yield* stageImport({ ...input, cursor: staged.nextCursor })
      let activated = yield* activateImport(input)
      let calls = 1
      while (activated.nextCursor !== null && calls < 40) {
        activated = yield* activateImport(input)
        calls++
      }
      expect(calls).toBe(23)
      expect(activated.state).toBe("Activated")
      const workspace = yield* (yield* WorkspaceStore).read
      expect(workspace.tasks).toHaveLength(360)
      expect(workspace.notes).toHaveLength(360)
      expect(workspace.tasks.every((task) => task.revision === 5)).toBe(true)
      expect(workspace.notes.every((note) => note.revision === 6)).toBe(true)
    }),
  )
})

it("stages a normal 1 MiB plugin value as private bounded evidence and restores its logical value", async () => {
  const value = "λ".repeat(512 * 1024)
  const text = fixture({
    plugin_kv_large: [
      { id: "state", value: new TextEncoder().encode(value), value_type: 0 },
    ],
  })
  const chosen = {
    ...settings,
    namespaces: [
      {
        table: "plugin_kv_large",
        expectedSql: 'CREATE TABLE "plugin_kv_large" (id, value, value_type)',
        plugin: "large",
        scope: {
          _tag: "Machine",
          workspaceId: "workspace",
          machineId: "machine-1",
        },
      },
    ],
  }
  const plan = await Effect.runPromise(planImport(text, chosen))
  await run(
    Effect.gen(function* () {
      const input = {
        text,
        settings: chosen,
        expectedPlanDigest: plan.planDigest,
      }
      let staged = yield* stageImport(input)
      while (staged.nextCursor !== null)
        staged = yield* stageImport({ ...input, cursor: staged.nextCursor })
      const activated = yield* activateImport(input)
      expect(activated.state).toBe("Activated")
      const entry = plan.scoped[0]
      if (!entry) throw new Error("Missing plugin fixture")
      const stored = yield* (yield* PluginStore).get({
        scope: entry.scope,
        plugin: entry.plugin,
        key: entry.key,
      })
      expect(stored?.value).toEqual({ _tag: "Json", content: value })
      expect((yield* activateImport(input)).receipt?.receiptId).toBe(
        activated.receipt?.receiptId,
      )
    }),
  )
  const evidence = await env.DB.prepare(
    "SELECT max(length(CAST(record AS BLOB))) AS bytes FROM persistence_archive_records",
  ).first<{ bytes: number }>()
  expect(evidence?.bytes).toBeLessThanOrEqual(65536)
  const head = await env.DB.prepare(
    "SELECT value FROM persistence_plugin_records WHERE plugin='large'",
  ).first<{ value: string }>()
  expect(head?.value).toContain("Chunked")
}, 30000)

it("refuses a completion receipt when an adapter has not verified every operational source table", async () => {
  const text = fixture({
    plugin_kv_todos: [kv("workspace", { version: 1, tasks: [] })],
  })
  const plan = await Effect.runPromise(planImport(text, settings))
  await run(
    Effect.gen(function* () {
      const input = { text, settings, expectedPlanDigest: plan.planDigest }
      yield* stageImport(input)
      const failure = yield* activateImport(input).pipe(
        Effect.provideService(ImportTargets, {
          prepare: () => Effect.void,
          apply: () => Effect.succeed({ nextCursor: null }),
        }),
        Effect.flip,
      )
      expect(failure.reason).toBe("Conflict")
      expect(
        yield* loadReceipt({
          workspaceId: settings.workspaceId,
          importId: settings.importId,
        }),
      ).toBeNull()
      expect((yield* (yield* ImportGate).status)?.phase).toBe("Activating")
    }),
  )
})

it("restores only application state without claiming execution coverage or creating a receipt", async () => {
  const text = fixture({
    sessions: [{ ...session, thread: "discord:thread-1", ended_at: 3 }],
    plugin_kv_todos: [
      kv("workspace", {
        version: 1,
        tasks: [
          {
            id: "application-task",
            title: "Application-only restore",
            description: "",
            project: null,
            priority: 1,
            status: "todo",
            revision: 4,
            createdAt: 1,
            updatedAt: 2,
            sources: [],
          },
        ],
      }),
    ],
  })
  const chosen = {
    ...settings,
    sessions: [
      {
        sessionId: session.id,
        machineId: "machine-1",
        connectionId: "discord",
        actorId: "owner",
      },
    ],
  }
  const plan = await Effect.runPromise(planImport(text, chosen))
  await run(
    Effect.gen(function* () {
      const gate = yield* ImportGate
      const targets = yield* ApplicationImportTargets
      const identity = {
        workspaceId: settings.workspaceId,
        importId: settings.importId,
        sourceDigest: plan.sourceDigest,
        planDigest: plan.planDigest,
      }
      yield* gate.acquire(identity)
      yield* gate.beginActivation(identity)
      expect((yield* targets.verify(plan).pipe(Effect.flip)).reason).toBe(
        "Blocked",
      )
      expect((yield* targets.apply(plan, 32).pipe(Effect.flip)).reason).toBe(
        "Conflict",
      )
      yield* targets.prepare(plan, 0)
      expect((yield* targets.apply(plan, 0)).nextCursor).toBeNull()
      expect((yield* targets.apply(plan, 0)).nextCursor).toBeNull()
      const verified = yield* targets.verify(plan)
      expect(verified.operationalTables).toEqual([
        { table: "plugin_kv_todos", rows: 1 },
      ])
      expect(
        yield* loadReceipt({
          workspaceId: settings.workspaceId,
          importId: settings.importId,
        }),
      ).toBeNull()
      expect((yield* gate.status)?.phase).toBe("Activating")
    }),
  )
  expect(
    (await env.DB.prepare("SELECT session_id FROM execution_sessions").all())
      .results,
  ).toEqual([])
  expect(
    (
      await env.DB.prepare(
        "SELECT revision FROM workspace_tasks WHERE id='application-task'",
      ).all()
    ).results,
  ).toEqual([{ revision: 4 }])
})
