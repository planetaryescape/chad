import { createHash } from "node:crypto"
import { DateTime, Effect, Exit, Schema } from "effect"
import { ChatMessage, ChatThread } from "effect/chat"
import { expect, it } from "vitest"
import { parseExport, previewImport } from "../src/import/Preview.ts"
import { planImport } from "../src/import/Plan.ts"
import { decodeKeyValues } from "../src/import/Source.ts"
import type { Cell } from "../src/import/Envelope.ts"

function fixture(table = "sessions", count = 260) {
  const records = Array.from({ length: count }, (_, id) => [
    { type: "integer", value: String(id) },
    { type: "text", value: "private fixture content" },
  ])
  return {
    format: "chad-sqlite-export",
    version: 1,
    provenance: {
      sourceFile: "fixture.sqlite",
      exportedAt: "2026-12-18T00:00:00Z",
      sqliteVersion: "3.53.0",
      userVersion: 0,
      schemaVersion: 1,
      snapshot: "sqlite-read-transaction",
    },
    schema: [
      {
        type: "table",
        name: table,
        tableName: table,
        sql: `CREATE TABLE ${table} (id INTEGER, value TEXT)`,
      },
    ],
    tables: [
      {
        name: table,
        columns: ["id", "value"],
        rowCount: records.length,
        recordBytes: records.reduce(
          (sum, row) =>
            sum + new TextEncoder().encode(JSON.stringify(row)).byteLength,
          0,
        ),
        records,
      },
    ],
  }
}

it("plans bounded archive batches without granting operational migration or writes", async () => {
  const preview = await Effect.runPromise(
    previewImport(JSON.stringify(fixture())),
  )
  expect(preview).toMatchObject({
    rows: 260,
    retainedTables: 1,
    preservationCoverage: "classified",
    operationalMigrationComplete: false,
    cloudWritesAllowed: false,
  })
  expect(preview.batches.map((batch) => [batch.offset, batch.count])).toEqual([
    [0, 128],
    [128, 128],
    [256, 4],
  ])
  expect(JSON.stringify(preview)).not.toContain("private fixture content")
})

it("blocks unknown namespaces until exact schema archive disposition is supplied", async () => {
  const source = fixture("plugin_kv_custom")
  const text = JSON.stringify(source)
  expect(Exit.isFailure(await Effect.runPromiseExit(previewImport(text)))).toBe(
    true,
  )
  expect(
    Exit.isFailure(
      await Effect.runPromiseExit(
        previewImport(JSON.stringify(fixture("empty_unknown", 0))),
      ),
    ),
  ).toBe(true)
  const disposition = {
    table: "plugin_kv_custom",
    expectedSql: source.schema[0]?.sql,
    disposition: "retained-archive",
    reason:
      "Owner reviewed namespace; retained pending decoder and scope verification",
  }
  expect(
    (await Effect.runPromise(previewImport(text, [disposition]))).rows,
  ).toBe(260)
  expect(
    Exit.isFailure(
      await Effect.runPromiseExit(
        previewImport(text, [
          {
            ...disposition,
            expectedSql: "different schema",
          },
        ]),
      ),
    ),
  ).toBe(true)
})

it("rejects missing inventory, incorrect counts, bytes and invalid lossless cells", async () => {
  const original = fixture("sessions", 1)
  const first = original.tables[0]
  if (!first) throw new Error("Fixture table missing")
  for (const invalid of [
    { ...original, tables: [] },
    { ...original, tables: [first, first] },
    { ...original, tables: [{ ...first, rowCount: 2 }] },
    { ...original, tables: [{ ...first, recordBytes: 0 }] },
    {
      ...original,
      tables: [
        {
          ...first,
          records: [[{ type: "integer", value: "9223372036854775808" }]],
        },
      ],
    },
    {
      ...original,
      tables: [{ ...first, records: [[{ type: "blob", value: "not hex" }]] }],
    },
    ...[
      { type: "text-chunks", chunks: ["x".repeat(32769)] },
      { type: "blob-chunks", chunks: ["f"] },
      { type: "text-chunks", chunks: [] },
    ].map((cell) => {
      const records = [[{ type: "integer", value: "1" }, cell]]
      return {
        ...original,
        tables: [
          {
            ...first,
            records,
            recordBytes: new TextEncoder().encode(JSON.stringify(records[0]))
              .byteLength,
          },
        ],
      }
    }),
  ]) {
    expect(
      Exit.isFailure(
        await Effect.runPromiseExit(previewImport(JSON.stringify(invalid))),
      ),
    ).toBe(true)
  }
  const bytes = Uint8Array.from({ length: 256 }, (_, index) => index)
  for (const chunked of [false, true]) {
    const binary = inventory({
      plugin_kv_binary: [{ id: "binary", value: bytes, value_type: 1 }],
    })
    const table = binary.tables[0]
    if (!table) throw new Error("Fixture binary table missing")
    if (chunked) {
      table.records = table.records.map((row) =>
        row.map((cell): Cell => {
          if (cell.type !== "blob") return cell
          const chunks: Array<string> = []
          for (let offset = 0; offset < cell.value.length; offset += 128)
            chunks.push(cell.value.slice(offset, offset + 128))
          return { type: "blob-chunks", chunks }
        }),
      )
      table.recordBytes = table.records.reduce(
        (sum, row) =>
          sum + new TextEncoder().encode(JSON.stringify(row)).byteLength,
        0,
      )
    }
    const decoded = await Effect.runPromise(
      Effect.gen(function* () {
        const envelope = yield* parseExport(JSON.stringify(binary))
        return yield* decodeKeyValues(envelope, "plugin_kv_binary")
      }),
    )
    expect(decoded).toEqual([{ key: "binary", value: bytes }])
  }
})

type SqlValue = string | number | null | Uint8Array

function inventory(
  data: Readonly<
    Record<string, ReadonlyArray<Readonly<Record<string, SqlValue>>>>
  >,
) {
  const template = fixture()
  return {
    ...template,
    schema: Object.entries(data).map(([name, rows]) => ({
      type: "table",
      name,
      tableName: name,
      sql: `CREATE TABLE ${name} (${Object.keys(rows[0] ?? {}).join(",")})`,
    })),
    tables: Object.entries(data).map(([name, rows]) => {
      const columns = Object.keys(rows[0] ?? {})
      const records = rows.map((row) =>
        columns.map((column): Cell => {
          const value = row[column]
          if (value === null) return { type: "null" }
          if (typeof value === "string") return { type: "text", value }
          if (typeof value === "number")
            return { type: "integer", value: String(value) }
          if (value === undefined) throw new Error("Fixture column missing")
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
        rowCount: rows.length,
        records,
        recordBytes: records.reduce(
          (sum, row) =>
            sum + new TextEncoder().encode(JSON.stringify(row)).byteLength,
          0,
        ),
      }
    }),
  }
}

const kv = (id: string, value: unknown) => ({
  id,
  value: new TextEncoder().encode(JSON.stringify(value)),
  value_type: 0,
})

function normalFixture(timerThread = "discord:123") {
  const job = {
    name: "daily",
    id: "stable",
    prompt: "check",
    cron: "0 8 * * *",
    timezone: "UTC",
    thread: timerThread,
    enabled: true,
    notify: false,
    failures: 2,
    pausedBy: "owner",
  }
  const evidence = {
    organization: "example",
    projectId: "1",
    project: "example",
    issueId: "2",
    eventId: "0123456789abcdef0123456789abcdef",
    observedAt: 1,
  }
  const alert = {
    source: "sentry",
    state: "firing",
    deliveryId: `sentry-v1-${createHash("sha256").update(JSON.stringify(evidence)).digest("hex")}`,
    fingerprint: "example:1:2",
    ...evidence,
    level: "error",
    environment: "production",
  }
  return inventory({
    sessions: [
      {
        id: "session-1",
        thread: "discord:123",
        created_at: 1,
        kind: "thread",
        ended_at: null,
        environment: null,
        system: "system",
        chunks: JSON.stringify({ asphodel: "injected" }),
        generation: 2,
        fingerprint: "fingerprint",
        last_message_id: "42",
        last_message_at: 2,
        tasks: "[]",
      },
    ],
    session_messages: [
      {
        seq: 1,
        session_id: "session-1",
        message: JSON.stringify({
          role: "user",
          content: [{ type: "text", text: "hello" }],
        }),
      },
    ],
    turns: [
      {
        request_key: "message/discord:123/42",
        turn_id: "turn-1",
        session_id: "session-1",
        origin: "message",
        origin_plugin: null,
        origin_label: null,
        started_at: 2,
        ended_at: 3,
        outcome: "answered",
        failure: null,
        failure_detail: null,
        status_message_id: "43",
        starts: 1,
        graceful_cuts: 0,
        model: "fixture",
        input_tokens: 7,
        output_tokens: 3,
        cache_read_tokens: 2,
        cache_write_tokens: 1,
        context_tokens: 10,
      },
    ],
    steers: [{ request_key: "message/discord:123/41", turn_id: "turn-1" }],
    prompts: [
      { request_key: "message/discord:123/42", session_id: "session-1" },
    ],
    commands: [
      { event_key: "message/discord:123/40", thread: "discord:123", ran_at: 1 },
    ],
    session_updates: [
      {
        session_id: "session-1",
        seq: 1,
        turn_id: "turn-1",
        outcome: "answered",
        failure: null,
        notice_key: null,
        text: null,
      },
    ],
    notices: [
      {
        key: "plugin/notice",
        last_sent_at: 1,
        holds: 1,
        recorded_at: 1,
        text: "already delivered",
        delivered: 1,
      },
    ],
    timers: [
      {
        plugin: "cron",
        name: "daily#stable",
        cron: "0 8 * * *",
        timezone: "UTC",
        thread: timerThread,
        prompt: "check",
        label: "daily",
        mention: null,
        next_run: 60000,
      },
    ],
    plugin_kv_cron: [kv("daily", job)],
    plugin_kv_todos: [kv("workspace", { version: 1, tasks: [] })],
    plugin_kv_asphodel: [
      kv("spool/000000000000001-turn-1", {
        session_id: "session-1",
        message_at: "2026-12-18T00:00:00Z",
        timezone: "UTC",
        user_text: "hello",
        assistant_text: "waiting ingestion",
        author: { id: "owner", name: null, is_bot: false },
        platform: "discord",
        recall_id: null,
        forget_requested: false,
      }),
      kv("recall/turn-1", "recall-1"),
    ],
    "plugin_kv_sentry-alerts": [
      kv("sentry/alerts/v2", {
        version: 2,
        receipts: [{ alert, dispatch: "pending" }],
      }),
    ],
    core_discord_shards: [
      kv("primary/dfx-shard-state-0-1", {
        resumeUrl: "wss://gateway.discord.gg",
        sequence: 12,
        sessionId: "resume-1",
      }),
      kv("secondary/dfx-shard-state-0-1", {
        resumeUrl: "wss://gateway.discord.gg",
        sequence: 24,
        sessionId: "resume-2",
      }),
    ],
    cluster_messages: [
      {
        processed: 0,
        kind: 0,
        entity_type: "Timer",
        entity_id: "cron/daily#stable",
        tag: "fire",
        request_id: "100",
        payload: JSON.stringify({
          plugin: "cron",
          name: "daily#stable",
          at: 60000,
        }),
      },
    ],
    cluster_replies: [{ request_id: "99", payload: "{}" }],
    cluster_runners: [{ runner_id: "obsolete-source-runner" }],
    cluster_locks: [{ address: "obsolete-lock" }],
    chad_meta: [{ key: "shards", value: "1" }],
    effect_sql_migrations: [
      { migration_id: 5, name: "timers", created_at: "2026-12-18" },
    ],
  })
}

function normalSettings(source: ReturnType<typeof normalFixture>) {
  return {
    workspaceId: "workspace",
    importId: "import",
    sourceId: "source",
    sessions: [
      {
        sessionId: "session-1",
        machineId: "machine-1",
        connectionId: "discord-1",
        actorId: "owner",
      },
    ],
    timers: [],
    connector: null,
    connectors: [
      {
        sourceConnection: "primary",
        connectionId: "discord-1",
        connectorId: "desktop-1",
        machineId: "machine-1",
      },
      {
        sourceConnection: "secondary",
        connectionId: "discord-2",
        connectorId: "desktop-2",
        machineId: "machine-2",
      },
    ],
    cronMachines: [{ name: "daily", machineId: "machine-1" }],
    namespaces: ["asphodel", "sentry-alerts"].map((plugin) => ({
      table: `plugin_kv_${plugin}`,
      expectedSql: source.schema.find(
        (table) => table.name === `plugin_kv_${plugin}`,
      )?.sql,
      plugin,
      scope: {
        _tag: "Machine",
        workspaceId: "workspace",
        machineId: "machine-1",
      },
    })),
    retained: [],
    notices: [
      {
        key: "plugin/notice",
        machineId: "machine-1",
        connectionId: "discord-1",
        threadId: "123",
        direct: false,
      },
    ],
  }
}

it("plans every normal application state operationally while retaining obsolete coordination as history", async () => {
  const source = normalFixture()
  const settings = normalSettings(source)
  const plan = await Effect.runPromise(
    planImport(JSON.stringify(source), settings),
  )
  expect(plan.blockers).toEqual([])
  expect(plan.sourceReady).toBe(true)
  expect(
    plan.connections.map((entry) => [
      entry.connectionId,
      entry.machineId,
      entry.shardId,
    ]),
  ).toEqual([
    ["discord-1", "machine-1", "dfx-shard-state-0-1"],
    ["discord-2", "machine-2", "dfx-shard-state-0-1"],
  ])
  expect(plan.source.updates[0]?.text).toBeNull()
  expect(plan.timers[0]?.definition?.run.machineId).toBe("machine-1")
  expect(plan.cronJobs[0]?.source).toMatchObject({
    failures: 2,
    pausedBy: "owner",
  })
  expect(plan.cronJobs[0]?.workspaceRecord).toEqual({
    version: 1,
    workspaceId: "workspace",
    name: "daily",
    targetMachineId: "machine-1",
    timezone: "UTC",
    job: plan.cronJobs[0]?.source,
  })
  expect(plan.cronJobs[0]?.workspaceRecord.job).not.toHaveProperty(
    "targetMachineId",
  )
  expect(plan.executionTables.map((table) => table.table)).toEqual([
    "sessions",
    "session_messages",
    "turns",
    "steers",
    "prompts",
    "commands",
    "session_updates",
  ])
  expect(
    [...plan.executionTables, ...plan.applicationTables]
      .map((table) => table.table)
      .sort(),
  ).toEqual(plan.operationalTables.map((table) => table.table).sort())
  expect(
    Exit.isFailure(
      await Effect.runPromiseExit(
        planImport(JSON.stringify(source), {
          ...settings,
          cronMachines: [
            { name: "daily", machineId: "machine-1" },
            { name: "daily", machineId: "machine-2" },
          ],
        }),
      ),
    ),
  ).toBe(true)
  const oneShot = normalFixture()
  const replacements = inventory({
    plugin_kv_cron: [
      kv("daily", {
        name: "daily",
        id: "stable",
        prompt: "check",
        at: 60000,
        thread: "discord:123",
        enabled: true,
        notify: false,
        failures: 0,
      }),
    ],
    timers: [
      {
        plugin: "cron",
        name: "daily#stable",
        cron: null,
        timezone: null,
        thread: "discord:123",
        prompt: "check",
        label: "daily",
        mention: null,
        next_run: 60000,
      },
    ],
  })
  oneShot.tables = oneShot.tables.map(
    (table) =>
      replacements.tables.find(
        (replacement) => replacement.name === table.name,
      ) ?? table,
  )
  const unknownZone = await Effect.runPromise(
    planImport(JSON.stringify(oneShot), normalSettings(oneShot)),
  )
  expect(unknownZone.blockers).toContainEqual({
    reason: "CronTimezone",
    table: "plugin_kv_cron",
    key: "daily",
  })
  const explicitZone = await Effect.runPromise(
    planImport(JSON.stringify(oneShot), {
      ...normalSettings(oneShot),
      cronTimezone: "Pacific/Auckland",
    }),
  )
  expect(explicitZone.sourceReady).toBe(true)
  expect(explicitZone.cronJobs[0]?.workspaceRecord.timezone).toBe(
    "Pacific/Auckland",
  )
  expect(explicitZone.cronJobs[0]?.workspaceRecord.job).not.toHaveProperty(
    "timezone",
  )
  expect(plan.pendingIntents[0]?.disposition).toBe("mapped-timer")
  expect(plan.timerTargets[0]?.session.sessionId).toBe("session-1")
  expect(plan.timers[0]?.definition?.run.thread).toBe(
    plan.sessions[0]?.threadId,
  )
  expect(plan.scoped.map((entry) => entry.key)).toContain(
    "spool/000000000000001-turn-1",
  )
  expect(plan.sessions[0]?.target).toEqual({
    connectionId: "discord-1",
    threadId: "123",
    actorId: "owner",
    machineId: "machine-1",
  })
  expect(plan.sessions[0]?.sourceChatSource).toMatchObject({
    connection: "discord-1",
    threadId: "123",
    messageId: "42",
  })
  expect(plan.historicalTables.map((table) => table.table)).toEqual([
    "cluster_messages",
    "cluster_replies",
    "cluster_runners",
    "cluster_locks",
    "chad_meta",
    "effect_sql_migrations",
  ])
  const namespace = settings.namespaces[0]
  if (!namespace) throw new Error("Fixture namespace missing")
  const retainedOnly = {
    ...settings,
    namespaces: settings.namespaces.slice(1),
    retained: [
      {
        table: namespace.table,
        expectedSql: namespace.expectedSql,
        disposition: "retained-archive",
        reason: "not operational",
      },
    ],
  }
  const blocked = await Effect.runPromise(
    planImport(JSON.stringify(source), retainedOnly),
  )
  expect(blocked.sourceReady).toBe(false)
  expect(blocked.blockers).toContainEqual({
    reason: "PluginMapping",
    table: "plugin_kv_asphodel",
    key: "namespace",
  })
  const wrongScope = {
    ...settings,
    namespaces: settings.namespaces.map((entry) => ({
      ...entry,
      scope: { _tag: "Workspace", workspaceId: "workspace" },
    })),
  }
  expect(
    Exit.isFailure(
      await Effect.runPromiseExit(
        planImport(JSON.stringify(source), wrongScope),
      ),
    ),
  ).toBe(true)
  for (const notices of [
    [...settings.notices, ...settings.notices],
    settings.notices.map((notice) => ({ ...notice, key: "unknown" })),
    settings.notices.map((notice) => ({
      ...notice,
      machineId: "wrong-machine",
    })),
  ]) {
    expect(
      Exit.isFailure(
        await Effect.runPromiseExit(
          planImport(JSON.stringify(source), { ...settings, notices }),
        ),
      ),
    ).toBe(true)
  }
  const unseen = normalFixture("discord:999")
  const unseenSettings = normalSettings(unseen)
  const missingRoute = await Effect.runPromise(
    planImport(JSON.stringify(unseen), unseenSettings),
  )
  expect(
    missingRoute.blockers.some(
      (blocker) => blocker.reason === "TimerTargetAssignment",
    ),
  ).toBe(true)
  const routed = await Effect.runPromise(
    planImport(JSON.stringify(unseen), {
      ...unseenSettings,
      timerTargets: [
        {
          machineId: "machine-1",
          plugin: "cron",
          sourceThread: "discord:999",
          connectionId: "discord-1",
          actorId: "owner",
        },
      ],
    }),
  )
  expect(routed.sourceReady).toBe(true)
  expect(routed.timerTargets[0]?.target.threadId).toBe("999")
  expect(routed.timerTargets[0]?.session.sessionId).toMatch(/^chat-session:/)
  expect(routed.source.timers[0]?.thread).toBe("discord:999")
  expect(routed.timers[0]?.definition?.run.thread).toBe(
    routed.timerTargets[0]?.session.threadId,
  )
  const orphan = normalFixture()
  const turns = orphan.tables.find((table) => table.name === "turns")
  if (!turns) throw new Error("Fixture turns missing")
  const steers = orphan.tables.find((table) => table.name === "steers")
  if (!steers) throw new Error("Fixture steers missing")
  steers.records = []
  steers.rowCount = 0
  steers.recordBytes = 0
  turns.records = turns.records.map((row) =>
    row.map((cell, index): Cell => {
      const column = turns.columns[index]
      if (
        ["session_id", "turn_id", "origin", "started_at"].includes(column ?? "")
      )
        return { type: "null" }
      if (column === "request_key")
        return { type: "text", value: "opaque-historical-request" }
      return cell
    }),
  )
  turns.recordBytes = turns.records.reduce(
    (sum, row) =>
      sum + new TextEncoder().encode(JSON.stringify(row)).byteLength,
    0,
  )
  const orphanSettings = {
    ...normalSettings(orphan),
    historicalBindings: [
      {
        table: "turns",
        key: "opaque-historical-request",
        machineId: "machine-1",
      },
    ],
  }
  const orphanPlan = await Effect.runPromise(
    planImport(JSON.stringify(orphan), orphanSettings),
  )
  expect(orphanPlan.sourceReady).toBe(true)
  expect(orphanPlan.source.turns[0]).toMatchObject({
    request_key: "opaque-historical-request",
    session_id: null,
    turn_id: null,
    origin: null,
    started_at: null,
    outcome: "answered",
  })
  expect(orphanPlan.executionRequests).toEqual([])
  expect(
    Exit.isFailure(
      await Effect.runPromiseExit(
        planImport(JSON.stringify(orphan), {
          ...orphanSettings,
          historicalBindings: [
            ...orphanSettings.historicalBindings,
            ...orphanSettings.historicalBindings,
          ],
        }),
      ),
    ),
  ).toBe(true)
})

it("translates recoverable paused work and ordered timer queues without replaying framework ownership", async () => {
  const source = normalFixture()
  const turnTable = source.tables.find((table) => table.name === "turns")
  if (!turnTable) throw new Error("Fixture turns missing")
  turnTable.records = turnTable.records.map((row) =>
    row.map((cell, index): Cell =>
      ["outcome", "ended_at"].includes(turnTable.columns[index] ?? "")
        ? { type: "null" }
        : cell,
    ),
  )
  turnTable.recordBytes = turnTable.records.reduce(
    (sum, row) =>
      sum + new TextEncoder().encode(JSON.stringify(row)).byteLength,
    0,
  )
  const message = Schema.encodeSync(
    Schema.toCodecJson(ChatMessage.ChatMessage),
  )({
    id: "42",
    thread: ChatThread.ChatThread.make({ platform: "discord", id: "123" }),
    author: { id: "owner", isBot: false, isSelf: false },
    text: "continue this work",
    mentions: [],
    attachments: [],
    timestamp: DateTime.makeUnsafe(2),
    raw: {},
  })
  const cluster = inventory({
    cluster_messages: [
      {
        processed: 0,
        kind: 0,
        entity_type: "Session",
        entity_id: "discord:123",
        tag: "message",
        request_id: "101",
        payload: JSON.stringify({
          key: "message/discord:123/42",
          connection: "primary",
          message,
          attachments: [],
        }),
      },
      ...["queued-first", "queued-second"].map((key) => ({
        processed: 0,
        kind: 0,
        entity_type: "TimerRuns",
        entity_id: "cron/daily#stable",
        tag: "run",
        request_id: key,
        payload: JSON.stringify({
          key,
          plugin: "cron",
          name: "daily#stable",
          thread: "discord:123",
          prompt: key,
          label: "daily",
        }),
      })),
      {
        processed: 0,
        kind: 0,
        entity_type: "TimerRuns",
        entity_id: "cron/daily#stable",
        tag: "run",
        request_id: "stale",
        payload: JSON.stringify({
          key: "stale",
          plugin: "cron",
          name: "daily#stable",
          thread: "discord:123",
          prompt: "must not execute",
          label: "old occurrence",
          scheduledAt: 1,
        }),
      },
    ],
  }).tables[0]
  if (!cluster) throw new Error("Fixture cluster missing")
  source.tables = source.tables.map((table) =>
    table.name === "cluster_messages" ? cluster : table,
  )
  const settings = normalSettings(source)
  const paused = {
    ...settings,
    quiescence: {
      confirmedStopped: true,
      stoppedAt: 100,
      evidence: "Owner confirmed source executor stopped",
    },
  }
  const plan = await Effect.runPromise(
    planImport(JSON.stringify(source), paused),
  )
  expect(plan.sourceReady).toBe(true)
  expect(plan.pendingRequests).toHaveLength(1)
  expect(plan.pendingRequests[0]).toMatchObject({
    continuation: true,
    admission: {
      sessionId: "session-1",
      requestKey: "message/discord:123/42",
      turnId: "turn-1",
      payload: {
        _tag: "Message",
        text: "continue this work",
        metadata: {
          connection: "discord-1",
          messageId: "42",
          actorId: "owner",
          threadId: "123",
          attachments: [],
        },
      },
    },
  })
  expect(plan.queuedRuns.map((entry) => entry.source.key)).toEqual([
    "queued-first",
    "queued-second",
  ])
  expect(
    plan.queuedRuns.every((entry) => entry.admission === "unadmitted"),
  ).toBe(true)
  expect(plan.pendingIntents.at(-1)?.disposition).toBe("obsolete-queue")
  const unpaused = await Effect.runPromise(
    planImport(JSON.stringify(source), settings),
  )
  expect(unpaused.sourceReady).toBe(false)
  expect(unpaused.pendingRequests).toEqual([])
  const cancelled = await Effect.runPromise(
    planImport(JSON.stringify(source), {
      ...paused,
      reconciliations: [
        {
          table: "turns",
          key: "message/discord:123/42",
          disposition: "confirmed-cancelled",
          evidence: "Owner cancelled unfinished request",
        },
        {
          table: "cluster_messages",
          key: "mailbox-row/0",
          disposition: "confirmed-cancelled",
          evidence: "Same cancelled request receipt",
        },
      ],
    }),
  )
  expect(cancelled.sourceReady).toBe(true)
  expect(cancelled.pendingRequests).toEqual([])
  const timerKey = "timer/cron/daily#stable/60000"
  turnTable.records = turnTable.records.map((row) =>
    row.map((cell, index): Cell => {
      const column = turnTable.columns[index]
      if (column === "request_key") return { type: "text", value: timerKey }
      if (column === "origin") return { type: "text", value: "plugin" }
      if (column === "origin_plugin") return { type: "text", value: "cron" }
      if (column === "origin_label") return { type: "text", value: "daily" }
      return cell
    }),
  )
  turnTable.recordBytes = turnTable.records.reduce(
    (sum, row) =>
      sum + new TextEncoder().encode(JSON.stringify(row)).byteLength,
    0,
  )
  const running = inventory({
    cluster_messages: [
      {
        processed: 0,
        kind: 0,
        entity_type: "Session",
        entity_id: "discord:123",
        tag: "plugin",
        request_id: "103",
        payload: JSON.stringify({
          key: timerKey,
          connection: "primary",
          plugin: "cron",
          label: "daily",
          prompt: "check",
          timer: { name: "daily#stable", scheduledAt: 60000 },
        }),
      },
      {
        processed: 0,
        kind: 0,
        entity_type: "TimerRuns",
        entity_id: "cron/daily#stable",
        tag: "run",
        request_id: "104",
        payload: JSON.stringify({
          key: timerKey,
          plugin: "cron",
          name: "daily#stable",
          thread: "discord:123",
          prompt: "check",
          label: "daily",
          scheduledAt: 60000,
        }),
      },
    ],
    plugin_kv_cron: [
      kv("daily", {
        name: "daily",
        id: "stable",
        prompt: "check",
        cron: "0 8 * * *",
        timezone: "UTC",
        thread: "discord:123",
        enabled: true,
        notify: false,
        failures: 2,
        pausedBy: "owner",
        started: { turn: "turn-1", at: 2 },
      }),
    ],
  })
  source.tables = source.tables.map(
    (table) =>
      running.tables.find((replacement) => replacement.name === table.name) ??
      table,
  )
  const cronContinuation = await Effect.runPromise(
    planImport(JSON.stringify(source), paused),
  )
  expect(cronContinuation.blockers).toEqual([])
  expect(cronContinuation.pendingRequests).toHaveLength(1)
  expect(cronContinuation.pendingRequests[0]).toMatchObject({
    continuation: true,
    admission: {
      requestKey: timerKey,
      turnId: "turn-1",
      sessionId: "session-1",
      payload: { _tag: "Plugin", plugin: "cron" },
    },
  })
  expect(cronContinuation.pendingRequests[0]?.admission.payload).toEqual({
    _tag: "Plugin",
    plugin: "cron",
    input: {
      key: timerKey,
      name: "daily#stable",
      thread: cronContinuation.sessions[0]?.threadId,
      prompt: "check",
      label: "daily",
      mention: null,
      scheduledAt: 60000,
    },
  })
  expect(cronContinuation.queuedRuns).toMatchObject([
    {
      continuation: true,
      source: {
        key: timerKey,
        name: "daily#stable",
        scheduledAt: 60000,
        prompt: "check",
      },
    },
  ])
  const desired = source.tables.find((table) => table.name === "timers")
  const originalJob = cronContinuation.cronJobs[0]?.source
  if (!desired || !originalJob) throw new Error("Fixture timer missing")
  desired.records = desired.records.map((row) =>
    row.map((cell, index): Cell =>
      desired.columns[index] === "prompt"
        ? { type: "text", value: "updated desired template" }
        : cell,
    ),
  )
  desired.recordBytes = desired.records.reduce(
    (sum, row) =>
      sum + new TextEncoder().encode(JSON.stringify(row)).byteLength,
    0,
  )
  const changed = inventory({
    plugin_kv_cron: [
      kv("daily", { ...originalJob, prompt: "updated desired template" }),
    ],
  }).tables[0]
  if (!changed) throw new Error("Fixture cron metadata missing")
  source.tables = source.tables.map((table) =>
    table.name === changed.name ? changed : table,
  )
  const mailbox = source.tables.find(
    (table) => table.name === "cluster_messages",
  )
  if (!mailbox) throw new Error("Fixture mailbox missing")
  mailbox.records = mailbox.records.slice(0, 1)
  mailbox.rowCount = 1
  mailbox.recordBytes = mailbox.records.reduce(
    (sum, row) =>
      sum + new TextEncoder().encode(JSON.stringify(row)).byteLength,
    0,
  )
  const editedTemplate = await Effect.runPromise(
    planImport(JSON.stringify(source), paused),
  )
  expect(editedTemplate.blockers).toEqual([])
  expect(editedTemplate.timers[0]?.definition?.run.prompt).toBe(
    "updated desired template",
  )
  expect(editedTemplate.pendingRequests[0]?.admission.payload).toEqual(
    cronContinuation.pendingRequests[0]?.admission.payload,
  )
  expect(editedTemplate.queuedRuns).toMatchObject([
    {
      continuation: true,
      admission: "turn-started",
      source: {
        key: timerKey,
        name: "daily#stable",
        scheduledAt: 60000,
        prompt: "check",
      },
    },
  ])
  turnTable.records = turnTable.records.map((row) =>
    row.map((cell, index): Cell => {
      const column = turnTable.columns[index]
      if (column === "request_key")
        return { type: "text", value: "message/discord:123/42" }
      if (column === "outcome") return { type: "text", value: "answered" }
      if (column === "ended_at") return { type: "integer", value: "3" }
      return cell
    }),
  )
  turnTable.recordBytes = turnTable.records.reduce(
    (sum, row) =>
      sum + new TextEncoder().encode(JSON.stringify(row)).byteLength,
    0,
  )
  const notStarted = inventory({
    plugin_kv_cron: [
      kv("daily", {
        ...originalJob,
        prompt: "updated desired template",
        started: undefined,
      }),
    ],
  }).tables[0]
  if (!notStarted) throw new Error("Fixture cron metadata missing")
  source.tables = source.tables.map((table) =>
    table.name === notStarted.name ? notStarted : table,
  )
  const sessionAccepted = await Effect.runPromise(
    planImport(JSON.stringify(source), paused),
  )
  expect(sessionAccepted.blockers).toEqual([])
  expect(sessionAccepted.pendingRequests).toHaveLength(1)
  expect(sessionAccepted.pendingRequests[0]).toMatchObject({
    continuation: false,
    admission: { requestKey: timerKey, turnId: timerKey },
  })
  expect(sessionAccepted.queuedRuns).toMatchObject([
    {
      continuation: true,
      admission: "session-admitted",
      source: { key: timerKey },
    },
  ])
  const secondAccepted = inventory({
    cluster_messages: [
      {
        processed: 0,
        kind: 0,
        entity_type: "Session",
        entity_id: "discord:123",
        tag: "plugin",
        request_id: "105",
        payload: JSON.stringify({
          key: "queued-second-accepted",
          connection: "primary",
          plugin: "cron",
          label: "daily",
          prompt: "another accepted request",
          queuedFor: "daily#stable",
        }),
      },
    ],
  }).tables[0]?.records[0]
  if (!secondAccepted)
    throw new Error("Fixture second accepted request missing")
  mailbox.records.push(secondAccepted)
  mailbox.rowCount = mailbox.records.length
  mailbox.recordBytes = mailbox.records.reduce(
    (sum, row) =>
      sum + new TextEncoder().encode(JSON.stringify(row)).byteLength,
    0,
  )
  const multipleAccepted = await Effect.runPromise(
    planImport(JSON.stringify(source), paused),
  )
  expect(multipleAccepted.sourceReady).toBe(false)
  expect(multipleAccepted.blockers).toContainEqual({
    reason: "TimerLaneReconciliation",
    table: "cluster_messages",
    key: JSON.stringify(["machine-1", "cron", "daily#stable"]),
  })
})

it("keeps current paused manual cron runs but requires reconciliation for unadmitted obsolete job identities", async () => {
  const source = normalFixture()
  const oldName = "daily#previous"
  const oldKey = "manual-old-job"
  const queue = (name: string, key: string) => ({
    processed: 0,
    kind: 0,
    entity_type: "TimerRuns",
    entity_id: `cron/${name}`,
    tag: "run",
    request_id: "queue-request",
    payload: JSON.stringify({
      key,
      plugin: "cron",
      name,
      thread: "discord:123",
      prompt: "check",
      label: "daily",
    }),
  })
  const replace = (data: Parameters<typeof inventory>[0]) => {
    const replacements = inventory(data)
    source.tables = source.tables.map(
      (table) =>
        replacements.tables.find(
          (replacement) => replacement.name === table.name,
        ) ?? table,
    )
  }
  replace({ cluster_messages: [queue(oldName, oldKey)] })
  const settings = {
    ...normalSettings(source),
    queuedTimers: [{ plugin: "cron", name: oldName, machineId: "machine-1" }],
  }
  const obsoleteIdentity = await Effect.runPromise(
    planImport(JSON.stringify(source), settings),
  )
  expect(obsoleteIdentity.blockers).toContainEqual({
    reason: "FrameworkPendingIntent",
    table: "cluster_messages",
    key: "mailbox-row/0",
  })
  const reconciled = await Effect.runPromise(
    planImport(JSON.stringify(source), {
      ...settings,
      reconciliations: [
        {
          table: "cluster_messages",
          key: "mailbox-row/0",
          disposition: "confirmed-cancelled",
          evidence:
            "Owner cancelled the queued run of the removed job identity",
        },
      ],
    }),
  )
  expect(reconciled.sourceReady).toBe(true)
  expect(reconciled.queuedRuns).toEqual([])
  expect(reconciled.pendingIntents[0]?.disposition).toBe("reconciled-queue")
  const turns = source.tables.find((table) => table.name === "turns")
  if (!turns) throw new Error("Fixture turns missing")
  turns.records = turns.records.map((row) =>
    row.map((cell, index): Cell => {
      const column = turns.columns[index]
      if (column === "request_key") return { type: "text", value: oldKey }
      if (column === "origin") return { type: "text", value: "plugin" }
      if (column === "origin_plugin") return { type: "text", value: "cron" }
      if (column === "origin_label") return { type: "text", value: "daily" }
      if (column === "outcome" || column === "ended_at") return { type: "null" }
      return cell
    }),
  )
  turns.recordBytes = turns.records.reduce(
    (sum, row) =>
      sum + new TextEncoder().encode(JSON.stringify(row)).byteLength,
    0,
  )
  replace({
    cluster_messages: [
      queue(oldName, oldKey),
      {
        processed: 0,
        kind: 0,
        entity_type: "Session",
        entity_id: "discord:123",
        tag: "plugin",
        request_id: "session-request",
        payload: JSON.stringify({
          key: oldKey,
          connection: "primary",
          plugin: "cron",
          label: "daily",
          prompt: "check",
          queuedFor: oldName,
        }),
      },
    ],
  })
  const admittedOriginal = await Effect.runPromise(
    planImport(JSON.stringify(source), {
      ...settings,
      quiescence: {
        confirmedStopped: true,
        stoppedAt: 100,
        evidence: "Owner confirmed source stopped",
      },
    }),
  )
  expect(admittedOriginal.sourceReady).toBe(true)
  expect(admittedOriginal.pendingRequests[0]?.admission).toMatchObject({
    requestKey: oldKey,
    turnId: "turn-1",
    payload: {
      _tag: "Plugin",
      plugin: "cron",
      input: { name: oldName, label: "daily" },
    },
  })
  expect(admittedOriginal.queuedRuns[0]).toMatchObject({
    continuation: true,
    admission: "turn-started",
    source: { name: oldName, label: "daily" },
  })
  turns.records = turns.records.map((row) =>
    row.map((cell, index): Cell => {
      const column = turns.columns[index]
      if (column === "outcome") return { type: "text", value: "answered" }
      if (column === "ended_at") return { type: "integer", value: "3" }
      return cell
    }),
  )
  turns.recordBytes = turns.records.reduce(
    (sum, row) =>
      sum + new TextEncoder().encode(JSON.stringify(row)).byteLength,
    0,
  )
  const timer = source.tables.find((table) => table.name === "timers")
  if (!timer) throw new Error("Fixture timers missing")
  timer.records = []
  timer.rowCount = 0
  timer.recordBytes = 0
  replace({
    cluster_messages: [queue("daily#stable", "manual-paused")],
    plugin_kv_cron: [
      kv("daily", {
        name: "daily",
        id: "stable",
        prompt: "check",
        cron: "0 8 * * *",
        timezone: "UTC",
        thread: "discord:123",
        enabled: false,
        notify: false,
        failures: 0,
      }),
    ],
  })
  const pausedManual = await Effect.runPromise(
    planImport(JSON.stringify(source), normalSettings(source)),
  )
  expect(pausedManual.sourceReady).toBe(true)
  expect(pausedManual.queuedRuns).toMatchObject([
    {
      continuation: false,
      admission: "unadmitted",
      source: { key: "manual-paused", name: "daily#stable" },
    },
  ])
  expect(pausedManual.pendingRequests).toEqual([])
})
