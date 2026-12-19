import { env } from "cloudflare:workers"
import { DateTime, Effect, Layer, Schema } from "effect"
import { ChatMessage, ChatThread } from "effect/chat"
import { expect, it } from "vitest"
import {
  canonicalJson,
  decode,
  type Json,
} from "../../src/shared/HistoryCodec.ts"
import { layerD1 } from "../src/execution/D1.ts"
import * as P from "../src/execution/Protocol.ts"
import {
  Execution,
  ExecutionRuntime,
  Machines,
  Sessions,
} from "../src/execution/Services.ts"
import {
  buildPreparedExecutionOperations,
  ExecutionTargets,
  executionTargets,
} from "../src/import/ExecutionTargets.ts"
import { gateLayer, ImportGate } from "../src/import/Gate.ts"
import { planImport, type ImportPlan } from "../src/import/Plan.ts"
import type { Cell } from "../src/import/Envelope.ts"
import { layer as plugins } from "../src/persistence/PluginStore.ts"
import { D1Binding } from "../src/storage/D1.ts"

type Row = Readonly<Record<string, string | number | null>>
function exported(data: Readonly<Record<string, ReadonlyArray<Row>>>) {
  const tables = Object.entries(data).map(([name, rows]) => {
    const columns = Object.keys(rows[0] ?? {})
    const records = rows.map((row) =>
      columns.map((column): Cell => {
        const value = row[column]
        if (value === undefined) throw new Error("Fixture column missing")
        if (value === null) return { type: "null" }
        if (typeof value === "number")
          return { type: "integer", value: String(value) }
        if (new TextEncoder().encode(value).byteLength > 24000) {
          return {
            type: "text-chunks",
            chunks: value.match(/[\s\S]{1,8000}/gu) ?? [],
          }
        }
        return { type: "text", value }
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
const machineId = P.MachineId.make("import-machine")
const sessionId = P.SessionId.make("original-session")
const requestKey = P.RequestKey.make("message/discord:123/42")
const incarnationId = P.IncarnationId.make("new-executor")
const message = (text: string): Json => ({
  role: "user",
  content: [{ type: "text", text }],
})
const sourceSession = {
  id: sessionId,
  thread: "discord:123",
  created_at: 1,
  ended_at: null,
  kind: "thread",
  environment: JSON.stringify({ cwd: "/original" }),
  system: "original system",
  chunks: JSON.stringify({ fixture: "already injected" }),
  generation: 7,
  fingerprint: "original-fingerprint",
  last_message_id: "42",
  last_message_at: 2,
  tasks: "[]",
}
const sourceTurn = {
  request_key: requestKey,
  turn_id: "original-turn",
  session_id: sessionId,
  origin: "message",
  origin_plugin: null,
  origin_label: null,
  started_at: 2,
  ended_at: 3,
  outcome: "answered",
  failure: null,
  failure_detail: null,
  status_message_id: "43",
  starts: 2,
  graceful_cuts: 1,
  model: "original-model",
  input_tokens: 17,
  output_tokens: 9,
  cache_read_tokens: 5,
  cache_write_tokens: 3,
  context_tokens: 29,
}
const settings = {
  workspaceId: "workspace",
  importId: "execution-fixture",
  sourceId: "fixture",
  sessions: [
    {
      sessionId,
      machineId,
      connectionId: "discord-connection",
      actorId: "owner",
    },
  ],
  timers: [],
  connector: null,
  namespaces: [],
  retained: [],
}
const binding = Layer.succeed(D1Binding, env.DB)
const gate = gateLayer.pipe(Layer.provide(plugins), Layer.provide(binding))
const app = Layer.mergeAll(
  executionTargets.pipe(Layer.provide(gate), Layer.provide(binding)),
  gate,
  layerD1.pipe(
    Layer.provide(
      Layer.mergeAll(
        binding,
        Layer.succeed(ExecutionRuntime, {
          now: Effect.succeed(1000),
          nextAttemptId: Effect.succeed(P.AttemptId.make("new-attempt")),
        }),
      ),
    ),
  ),
)
const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    ExecutionTargets | ImportGate | Machines | Sessions | Execution
  >,
) => Effect.runPromise(effect.pipe(Effect.provide(app)))
const identity = (plan: ImportPlan) => ({
  workspaceId: plan.settings.workspaceId,
  importId: plan.settings.importId,
  sourceDigest: plan.sourceDigest,
  planDigest: plan.planDigest,
})
async function start(plan: ImportPlan) {
  expect(plan.blockers).toEqual([])
  await run(
    Effect.gen(function* () {
      yield* (yield* Machines).register(
        P.RegisterMachineInput.make({
          machineId,
          name: "Imported",
          capabilities: [],
          credentialHash: "sha256:fixture",
        }),
      )
      yield* (yield* ImportGate).acquire(identity(plan))
      yield* (yield* ExecutionTargets).prepare(plan)
      yield* (yield* ImportGate).beginActivation(identity(plan))
    }),
  )
}
async function finish(plan: ImportPlan, batchSize = 16) {
  let cursor = 0
  for (let pages = 0; pages < 1000; pages++) {
    const result = await run(
      Effect.gen(function* () {
        return yield* (yield* ExecutionTargets).apply(plan, cursor, batchSize)
      }),
    )
    if (result.nextCursor === null) return
    expect(result.nextCursor).toBeGreaterThan(cursor)
    cursor = result.nextCursor
  }
  throw new Error("Import did not finish within bounded pages")
}
async function history(plan: ImportPlan) {
  const result = await env.DB.prepare(
    "SELECT message FROM execution_history WHERE session_id=? AND generation=? ORDER BY sequence",
  )
    .bind(sessionId, `import:${plan.planDigest}`)
    .all()
  const values = result.results.map((row) =>
    Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(row.message),
  )
  const decoded = await decode(values)
  if (!decoded.ok) throw new Error(decoded.reason)
  return Schema.decodeUnknownSync(Schema.Array(Schema.Json))(decoded.value)
}

it("restores ordered oversized history, ended predecessors, outcomes and model-visible updates without replay", async () => {
  const giant = message("界🙂".repeat(1600000))
  const plan = await Effect.runPromise(
    planImport(
      exported({
        sessions: [
          { ...sourceSession, id: "ended-session", created_at: 0, ended_at: 1 },
          sourceSession,
        ],
        session_messages: [
          { seq: 2, session_id: sessionId, message: JSON.stringify(giant) },
          {
            seq: 1,
            session_id: sessionId,
            message: JSON.stringify(message("first")),
          },
        ],
        turns: [
          {
            ...sourceTurn,
            request_key: "message/discord:123/39",
            turn_id: null,
            started_at: 0,
            ended_at: 1,
            outcome: "failed",
            failure: "Internal",
          },
          sourceTurn,
        ],
        prompts: [{ request_key: requestKey, session_id: sessionId }],
        steers: [
          { request_key: "message/discord:123/41", turn_id: "original-turn" },
        ],
        commands: [
          {
            event_key: "message/discord:123/40",
            thread: "discord:123",
            ran_at: 1,
          },
        ],
        session_updates: [
          {
            session_id: sessionId,
            seq: 1,
            turn_id: "original-turn",
            outcome: "answered",
            failure: null,
            notice_key: null,
            text: null,
          },
        ],
      }),
      {
        ...settings,
        sessions: [
          ...settings.sessions,
          {
            sessionId: "ended-session",
            machineId,
            connectionId: "discord-connection",
            actorId: "owner",
          },
        ],
      },
    ),
  )
  await start(plan)
  await finish(plan)
  const restored = await history(plan)
  expect(canonicalJson(restored.slice(0, 2))).toBe(
    canonicalJson([message("first"), giant]),
  )
  expect(restored[2]).toMatchObject({
    role: "user",
    options: { chad: { updates: 1 } },
  })
  expect(JSON.stringify(restored[2])).toContain("answer could not be posted")
  expect(JSON.stringify(restored[2])).toContain("1 turn failed with Internal")
  expect(
    (await env.DB.prepare("SELECT state FROM execution_requests").all())
      .results,
  ).toEqual([{ state: "Finished" }])
  expect(
    (
      await env.DB.prepare(
        "SELECT model,started_at,ended_at FROM execution_turn_details",
      ).all()
    ).results,
  ).toEqual([{ model: "original-model", started_at: 2, ended_at: 3 }])
  expect(
    (
      await env.DB.prepare(
        "SELECT consumed_by FROM import_execution_updates",
      ).all()
    ).results,
  ).toEqual([{ consumed_by: `import-history:${plan.planDigest}` }])
  expect(
    (
      await env.DB.prepare(
        "SELECT ended,successor_id FROM execution_sessions WHERE session_id='ended-session'",
      ).all()
    ).results,
  ).toEqual([{ ended: 1, successor_id: sessionId }])
  await run(
    Effect.gen(function* () {
      expect(yield* (yield* ImportGate).executionAllowed).toBe(false)
    }),
  )
  await finish(plan)
  await env.DB.prepare(
    "UPDATE execution_history SET message='null' WHERE session_id=? AND sequence=(SELECT MAX(sequence) FROM execution_history WHERE session_id=?)",
  )
    .bind(sessionId, sessionId)
    .run()
  await expect(finish(plan)).rejects.toMatchObject({ reason: "Conflict" })
}, 120000)

it("publishes pending continuation only from decoded source payload and preserves the first claim state", async () => {
  const original = Schema.encodeSync(
    Schema.toCodecJson(ChatMessage.ChatMessage),
  )({
    id: "42",
    thread: ChatThread.ChatThread.make({ platform: "discord", id: "123" }),
    author: { id: "owner", isBot: false, isSelf: false },
    text: "original prompt",
    mentions: [],
    attachments: [],
    timestamp: DateTime.makeUnsafe(2),
    raw: {},
  })
  const plan = await Effect.runPromise(
    planImport(
      exported({
        sessions: [sourceSession],
        session_messages: [
          {
            seq: 1,
            session_id: sessionId,
            message: JSON.stringify(message("already committed prompt")),
          },
        ],
        turns: [{ ...sourceTurn, ended_at: null, outcome: null }],
        prompts: [{ request_key: requestKey, session_id: sessionId }],
        cluster_messages: [
          {
            processed: 0,
            kind: 0,
            entity_type: "Session",
            entity_id: "discord:123",
            tag: "message",
            request_id: "101",
            payload: JSON.stringify({
              key: requestKey,
              connection: "primary",
              message: original,
              attachments: [],
            }),
          },
        ],
      }),
      {
        ...settings,
        connector: {
          connectionId: "discord-connection",
          connectorId: "discord-connector",
          machineId,
        },
        quiescence: {
          confirmedStopped: true,
          stoppedAt: 100,
          evidence: "Disposable source stopped",
        },
      },
    ),
  )
  await start(plan)
  await finish(plan)
  const gatedAdmission = await run(
    Effect.gen(function* () {
      const sessions = yield* Sessions
      const stored = yield* sessions.get(sessionId)
      expect(stored).toBeDefined()
      expect((yield* (yield* ImportGate).status)?.phase).toBe("Activating")
      return yield* sessions
        .admit(
          P.AdmitInput.make({
            sessionId,
            requestKey: P.RequestKey.make("blocked-new-request"),
            turnId: P.TurnId.make("blocked-new-turn"),
            payload: P.RequestPayload.cases.Message.make({
              text: "not admitted",
              source: "fixture",
            }),
          }),
        )
        .pipe(Effect.result)
    }),
  )
  await env.DB.prepare(
    "UPDATE import_gate SET phase='Open',receipt_id=? WHERE id=1",
  )
    .bind("c".repeat(64))
    .run()
  await run(
    Effect.gen(function* () {
      yield* (yield* Machines).connect(
        machineId,
        P.ConnectInput.make({ machineId, incarnationId, protocolVersion: 1 }),
      )
      const claimed = yield* (yield* Execution).claim(
        machineId,
        P.ClaimInput.make({
          requestKey,
          incarnationId,
          operationId: P.OperationId.make("first-import-claim"),
        }),
      )
      expect(claimed._tag).toBe("Granted")
      if (claimed._tag !== "Granted")
        throw new Error("Continuation not granted")
      expect(claimed.execution.turnId).toBe("original-turn")
      const snapshot = yield* (yield* Execution).snapshot(
        machineId,
        claimed.execution,
      )
      expect(snapshot).toMatchObject({
        resumed: true,
        promptHeld: true,
        nativeState: {
          sourceSessionId: sessionId,
          generation: 7,
          chunks: { fixture: "already injected" },
          tasks: [],
          fingerprint: "original-fingerprint",
        },
        metadata: {
          connection: "discord-connection",
          threadId: "123",
          messageId: "42",
          actorId: "owner",
          attachments: [],
        },
        usage: {
          inputTokens: 17,
          outputTokens: 9,
          cacheRead: 5,
          cacheWrite: 3,
          contextTokens: 29,
        },
      })
    }),
  )
  expect(await history(plan)).toEqual([message("already committed prompt")])
  expect(gatedAdmission._tag).toBe("Failure")
})

it("refuses forged cursors, foreign gate identity and conflicting rows atomically", async () => {
  const plan = await Effect.runPromise(
    planImport(
      exported({
        sessions: [sourceSession],
        turns: [sourceTurn],
      }),
      settings,
    ),
  )
  await start(plan)
  await run(
    Effect.gen(function* () {
      const targets = yield* ExecutionTargets
      expect(
        (yield* targets.apply(plan, 10, 16).pipe(Effect.result))._tag,
      ).toBe("Failure")
    }),
  )
  await env.DB.prepare(
    "INSERT INTO execution_sessions(session_id,thread_id,machine_id,revision,ended,snapshot) VALUES (?,?,?,0,0,'{}')",
  )
    .bind(sessionId, "unrelated-thread", machineId)
    .run()
  await run(
    Effect.gen(function* () {
      expect(
        (yield* (yield* ExecutionTargets)
          .apply(plan, 0, 16)
          .pipe(Effect.result))._tag,
      ).toBe("Failure")
    }),
  )
  expect(
    (
      await env.DB.prepare(
        "SELECT thread_id,snapshot FROM execution_sessions",
      ).all()
    ).results,
  ).toEqual([{ thread_id: "unrelated-thread", snapshot: "{}" }])
  expect(
    (await env.DB.prepare("SELECT * FROM import_execution_receipts").all())
      .results,
  ).toEqual([])
  await env.DB.prepare(
    "UPDATE execution_sessions SET session_id='other-session',thread_id=?",
  )
    .bind(plan.sessions[0]?.threadId)
    .run()
  await run(
    Effect.gen(function* () {
      expect(
        (yield* (yield* ExecutionTargets)
          .apply(plan, 0, 16)
          .pipe(Effect.result))._tag,
      ).toBe("Failure")
    }),
  )
  expect(
    (await env.DB.prepare("SELECT session_id FROM execution_sessions").all())
      .results,
  ).toEqual([{ session_id: "other-session" }])
  expect(
    (await env.DB.prepare("SELECT * FROM import_execution_receipts").all())
      .results,
  ).toEqual([])
  await env.DB.prepare("UPDATE import_gate SET plan_digest=?")
    .bind("f".repeat(64))
    .run()
  await run(
    Effect.gen(function* () {
      expect(
        (yield* (yield* ExecutionTargets).prepare(plan).pipe(Effect.result))
          ._tag,
      ).toBe("Failure")
    }),
  )
})

it("retains legitimate nullable historical turns with explicit machine binding and no invented public IDs", async () => {
  const orphan = {
    ...sourceTurn,
    request_key: "opaque-history",
    session_id: null,
    turn_id: null,
    origin: null,
    started_at: null,
  }
  const plan = await Effect.runPromise(
    planImport(
      exported({
        sessions: [sourceSession],
        turns: [orphan],
      }),
      {
        ...settings,
        historicalBindings: [
          { table: "turns", key: "opaque-history", machineId },
        ],
      },
    ),
  )
  await start(plan)
  await finish(plan)
  expect(
    (await env.DB.prepare("SELECT * FROM execution_requests").all()).results,
  ).toEqual([])
  const receipts = await env.DB.prepare(
    "SELECT session_id,turn_id,value FROM import_execution_receipts WHERE kind='turns'",
  ).all()
  expect(receipts.results).toHaveLength(1)
  const receipt = receipts.results[0]
  expect(receipt).toMatchObject({ session_id: null, turn_id: null })
  expect(
    Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(
      receipt?.value,
    ),
  ).toMatchObject({
    native: orphan,
    binding: { machineId, policy: "explicit", sessionId: null },
  })
})

it("does not consume pending updates when complete history publication cannot commit", async () => {
  const plan = await Effect.runPromise(
    planImport(
      exported({
        sessions: [sourceSession],
        session_updates: [
          {
            session_id: sessionId,
            seq: 4,
            turn_id: null,
            outcome: null,
            failure: null,
            notice_key: "delivered-notice",
            text: "owner already saw this notice",
          },
        ],
      }),
      settings,
    ),
  )
  await start(plan)
  let cursor = 0
  let seeded = false
  for (let pages = 0; pages < 20; pages++) {
    const result = await run(
      Effect.gen(function* () {
        return yield* (yield* ExecutionTargets).apply(plan, cursor, 1)
      }),
    )
    const rows = await env.DB.prepare(
      "SELECT consumed_by FROM import_execution_updates",
    ).all()
    if (rows.results.length > 0) {
      expect(rows.results).toEqual([{ consumed_by: null }])
      seeded = true
      break
    }
    if (result.nextCursor === null) break
    cursor = result.nextCursor
  }
  expect(seeded).toBe(true)
  await env.DB.prepare(
    "INSERT INTO execution_history(session_id,generation,sequence,message) VALUES (?,?,999,'null')",
  )
    .bind(sessionId, `import:${plan.planDigest}`)
    .run()
  await expect(finish(plan)).rejects.toMatchObject({ reason: "Conflict" })
  expect(
    (
      await env.DB.prepare(
        "SELECT consumed_by FROM import_execution_updates",
      ).all()
    ).results,
  ).toEqual([{ consumed_by: null }])
  expect(
    (
      await env.DB.prepare(
        "SELECT json_extract(snapshot,'$.historyLength') AS published FROM execution_sessions",
      ).all()
    ).results,
  ).toEqual([{ published: 0 }])
})

it("applies validated prepared operations under the manifest gate while retaining normalized plan provenance", async () => {
  const plan = await Effect.runPromise(
    planImport(
      exported({
        sessions: [sourceSession],
        session_messages: [
          {
            seq: 1,
            session_id: sessionId,
            message: JSON.stringify(message("prepared source history")),
          },
        ],
        session_updates: [
          {
            session_id: sessionId,
            seq: 1,
            turn_id: null,
            outcome: null,
            failure: null,
            notice_key: "posted",
            text: "already delivered",
          },
        ],
      }),
      settings,
    ),
  )
  const operations = await Effect.runPromise(
    buildPreparedExecutionOperations(plan),
  )
  await start(plan)
  const manifestIdentity = { ...identity(plan), planDigest: "e".repeat(64) }
  await env.DB.prepare("UPDATE import_gate SET plan_digest=?")
    .bind(manifestIdentity.planDigest)
    .run()
  const context = {
    normalizedPlanDigest: plan.planDigest,
    firstOperation: 0,
    totalOperations: operations.length,
    pageIndex: 0,
    totalPages: 1,
  }
  await run(
    Effect.gen(function* () {
      const targets = yield* ExecutionTargets
      yield* targets.applyPrepared(manifestIdentity, operations, context)
      yield* targets.applyPrepared(manifestIdentity, operations, context)
      expect(yield* (yield* ImportGate).executionAllowed).toBe(false)
    }),
  )
  expect((await history(plan))[0]).toEqual(message("prepared source history"))
  expect(
    (
      await env.DB.prepare(
        "SELECT consumed_by,plan_digest FROM import_execution_updates",
      ).all()
    ).results,
  ).toEqual([
    {
      consumed_by: `import-history:${plan.planDigest}`,
      plan_digest: plan.planDigest,
    },
  ])
})
