import { env } from "cloudflare:workers"
import { SELF } from "cloudflare:test"
import { and, asc, eq, gt } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Effect, Layer, Redacted, Schema } from "effect"
import { expect, it } from "vitest"
import { decode as decodeHistory } from "../../src/shared/HistoryCodec.ts"
import {
  AccessTokens,
  Authentication,
  AuthenticationError,
  MachineCredentials,
} from "../src/auth/Authentication.ts"
import { CredentialCryptoLive } from "../src/auth/Crypto.ts"
import { layerD1 } from "../src/execution/D1.ts"
import { executionRuntimeLive } from "../src/execution/Runtime.ts"
import {
  Connections,
  layer as connectionServices,
} from "../src/connections/Connections.ts"
import {
  layer as connectionStores,
  ConnectionStore,
} from "../src/persistence/ConnectionStore.ts"
import { layer as workspaceStore } from "../src/workspace/D1WorkspaceStore.ts"
import { WorkspaceStore } from "../src/workspace/WorkspaceStore.ts"
import { layer as cronStore, CronStore } from "../src/cron/Store.ts"
import { layer as cronThreadAssignment } from "../src/entities/CronThreadAssignmentD1.ts"
import {
  layer as poolLayer,
  admissionThroughPool,
  PoolClients,
} from "../src/entities/PoolClients.ts"
import { nativeTargets } from "../src/import/NativeTargets.ts"
import { workspaceTargets } from "../src/import/WorkspaceTargets.ts"
import { timerTargets } from "../src/import/TimerTargets.ts"
import { noticeTargets } from "../src/import/ImportNotices.ts"
import { timerId } from "../../src/TimerIdentity.ts"
import { Notices, layer as noticeStore } from "../src/persistence/Notices.ts"
import { PluginStore } from "../src/persistence/PluginStore.ts"
import * as M from "../src/persistence/Model.ts"
import * as P from "../src/execution/Protocol.ts"
import {
  ExecutionRuntime,
  Machines,
  Sessions,
} from "../src/execution/Services.ts"
import * as T from "../src/execution/Tables.ts"
import { ImportInvalid, type Cell } from "../src/import/Envelope.ts"
import {
  sourceReceipts,
  sourceUpdates,
} from "../src/import/execution-schema.ts"
import { executionTargets } from "../src/import/ExecutionTargets.ts"
import { gateLayer, ImportGate } from "../src/import/Gate.ts"
import { OperatorApproval } from "../src/import/Http.ts"
import { OperationPageBytes } from "../src/import/Paged.ts"
import {
  preparedProtocol,
  preparedTargets,
  prepareNativePagedImport,
} from "../src/import/Prepared.ts"
import { makePreparedImportHandler } from "../src/import/PreparedHttp.ts"
import { ImportReceipt, loadReceipt } from "../src/import/Receipt.ts"
import { layer as archives } from "../src/persistence/ImportArchive.ts"
import { layer as plugins } from "../src/persistence/PluginStore.ts"
import { D1Binding } from "../src/storage/D1.ts"

type Value = null | number | string | Uint8Array
const cell = (value: Value): Cell => {
  if (value === null) return { type: "null" }
  if (typeof value === "number")
    return { type: "integer", value: String(value) }
  if (typeof value === "string") return { type: "text", value }
  return {
    type: "blob",
    value: Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join(
      "",
    ),
  }
}
const session = (index: number) => ({
  id: `original-session-${index}`,
  thread: "discord:123",
  created_at: index * 10,
  kind: "thread",
  ended_at: index === 0 ? 5 : null,
  environment: JSON.stringify({ cwd: `/source/${index}` }),
  system: `original-system-${index}`,
  chunks: JSON.stringify({ retained: `chunk-state-${index}` }),
  generation: index + 7,
  fingerprint: `original-fingerprint-${index}`,
  last_message_id: `original-message-${index}`,
  last_message_at: 20,
  tasks: "[]",
})
const sourceMessage = (index: number) => {
  let repetitions = 2560
  if (index === 0) repetitions = 32768
  if (index === 1) repetitions = 19200
  return {
    role: "user",
    content: [
      {
        type: "text",
        text: `${index}:` + "abcdefgh01234567".repeat(repetitions),
      },
    ],
  }
}
const turn = (index: number) => ({
  request_key: `original-request-${index}`,
  turn_id: `original-turn-${index}`,
  session_id: `original-session-${index}`,
  origin: "message",
  origin_plugin: null,
  origin_label: null,
  started_at: index * 10 + 1,
  ended_at: index * 10 + 2,
  outcome: index === 0 ? "answered" : "failed",
  failure: index === 0 ? null : "Internal",
  failure_detail: null,
  status_message_id: `original-status-${index}`,
  starts: 1,
  graceful_cuts: 0,
  model: "original-model",
  input_tokens: 7 + index,
  output_tokens: 3,
  cache_read_tokens: 2,
  cache_write_tokens: 1,
  context_tokens: 11,
})
const sentry = (size = 1024 * 1024) =>
  JSON.stringify({ version: 2, receipts: [], retained: "s".repeat(size) })
const kv = (id: string, value: unknown) => ({
  id,
  value: new TextEncoder().encode(JSON.stringify(value)),
  value_type: 0,
})
const fixture = (
  mailbox: "obsolete" | "unrecognized" = "obsolete",
  application: "none" | "mixed" | "oversized" = "none",
) => {
  const data: Readonly<
    Record<string, ReadonlyArray<Readonly<Record<string, Value>>>>
  > = {
    sessions: [session(0), session(1)],
    session_messages: Array.from({ length: 256 }, (_, index) => ({
      seq: index,
      session_id: `original-session-${Math.floor(index / 128)}`,
      message: JSON.stringify(sourceMessage(index)),
    })),
    turns: [turn(0), turn(1)],
    steers: [{ request_key: "original-steer", turn_id: "original-turn-0" }],
    prompts: [
      { request_key: "original-request-0", session_id: "original-session-0" },
    ],
    commands: [
      { event_key: "original-command", thread: "discord:123", ran_at: 22 },
    ],
    session_updates: [
      {
        session_id: "original-session-1",
        seq: 1,
        turn_id: "original-turn-1",
        outcome: "failed",
        failure: "Internal",
        notice_key: null,
        text: null,
      },
    ],
    cluster_messages: [
      {
        processed: 0,
        kind: 0,
        entity_type: mailbox === "obsolete" ? "Timer" : "UnrecognizedEntity",
        entity_id: "cron/retired",
        tag: "fire",
        request_id: "obsolete-source-wake",
        payload: JSON.stringify(
          mailbox === "obsolete"
            ? { plugin: "cron", name: "retired", at: 1 }
            : {},
        ),
      },
      {
        processed: 1,
        kind: 0,
        entity_type: "Timer",
        entity_id: "cron/completed",
        tag: "fire",
        request_id: "completed-source-wake",
        payload: "{}",
      },
      {
        processed: 0,
        kind: 1,
        entity_type: null,
        entity_id: null,
        tag: null,
        request_id: "source-coordination",
        payload: null,
      },
    ],
  }
  const applicationData: Readonly<
    Record<string, ReadonlyArray<Readonly<Record<string, Value>>>>
  > =
    application === "none"
      ? {}
      : {
          plugin_kv_todos: [
            kv("workspace", {
              version: 1,
              tasks: Array.from({ length: 35 }, (_, index) => ({
                id: `original-task-${index}`,
                title: "Original workspace task",
                description: "Preserved body",
                project: null,
                priority: 1,
                status: "todo",
                revision: 7,
                createdAt: 1,
                updatedAt: 2,
                sources: [],
              })),
            }),
          ],
          "plugin_kv_sentry-alerts": [
            {
              id: "sentry/alerts/v2",
              value_type: 0,
              value: new TextEncoder().encode(
                sentry(
                  application === "oversized" ? 3 * 1024 * 1024 : undefined,
                ),
              ),
            },
          ],
          core_discord_shards: [
            kv("dfx-shard-state-0-1", {
              resumeUrl: "wss://gateway.discord.gg",
              sequence: 1234,
              sessionId: "original-connector-resume",
            }),
          ],
          timers: [
            {
              plugin: "cron",
              name: "review#stable",
              cron: null,
              timezone: null,
              thread: "discord:123",
              prompt: "Original timer prompt",
              label: "review",
              mention: null,
              next_run: 60000,
            },
          ],
          plugin_kv_cron: [
            kv("review", {
              id: "stable",
              name: "review",
              prompt: "Original timer prompt",
              at: 60000,
              thread: "discord:123",
              enabled: true,
              notify: false,
              failures: 0,
            }),
          ],
          notices: [
            {
              key: "original-notice",
              last_sent_at: null,
              holds: 0,
              recorded_at: null,
              text: "Original recorded notice",
              delivered: 1,
            },
          ],
        }
  const tables = Object.entries({ ...data, ...applicationData }).map(
    ([name, rows]) => {
      const columns = Object.keys(rows[0] ?? {})
      const records = rows.map((row) =>
        columns.map((column) => {
          const value = row[column]
          if (value === undefined)
            throw new Error("Missing native fixture column")
          return cell(value)
        }),
      )
      return {
        name,
        columns,
        records,
        rowCount: rows.length,
        recordBytes: records.reduce(
          (total, row) =>
            total + new TextEncoder().encode(JSON.stringify(row)).byteLength,
          0,
        ),
      }
    },
  )
  return JSON.stringify({
    format: "chad-sqlite-export",
    version: 1,
    provenance: {
      sourceFile: "normal-native.sqlite",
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

const machineId = P.MachineId.make("native-paged-machine")
const ownerToken = "fixture-prepared-owner-not-real-123456789"
const authentication = Authentication.layer({
  ownerToken: Redacted.make(ownerToken),
  accessOwnerSubject: "prepared-owner",
}).pipe(
  Layer.provide(
    Layer.mergeAll(
      CredentialCryptoLive,
      Layer.succeed(MachineCredentials, {
        find: () => Effect.succeed(undefined),
      }),
      Layer.succeed(AccessTokens, {
        verify: (token) =>
          Redacted.value(token) === "prepared-dashboard"
            ? Effect.succeed({ subject: "prepared-owner" })
            : Effect.fail(
                new AuthenticationError({ reason: "unauthenticated" }),
              ),
      }),
    ),
  ),
)
const storage = Layer.mergeAll(
  archives,
  plugins,
  connectionStores,
  workspaceStore,
  cronStore.pipe(Layer.provide(cronThreadAssignment)),
  noticeStore.pipe(Layer.provide(connectionStores)),
  gateLayer.pipe(Layer.provide(plugins)),
).pipe(Layer.provide(Layer.succeed(D1Binding, env.DB)))
const execution = Layer.mergeAll(layerD1, executionTargets).pipe(
  Layer.provideMerge(storage),
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(D1Binding, env.DB),
      Layer.succeed(ExecutionRuntime, {
        now: Effect.succeed(1000),
        nextAttemptId: Effect.succeed(P.AttemptId.make("native-paged-attempt")),
      }),
    ),
  ),
)

const pool = poolLayer(SELF, Redacted.make("entities-proof"))
const connectionLayer = connectionServices.pipe(
  Layer.provide(
    Layer.mergeAll(
      execution,
      pool,
      admissionThroughPool.pipe(Layer.provide(pool)),
      connectionStores.pipe(Layer.provide(Layer.succeed(D1Binding, env.DB))),
      Layer.succeed(D1Binding, env.DB),
      executionRuntimeLive,
    ),
  ),
)
const applicationAdapters = Layer.mergeAll(
  workspaceTargets,
  timerTargets,
  noticeTargets,
).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      execution,
      pool,
      connectionLayer,
      Layer.succeed(D1Binding, env.DB),
    ),
  ),
)
const applicationLayer = nativeTargets.pipe(
  Layer.provideMerge(applicationAdapters),
)
const actualPrepared = preparedTargets.pipe(
  Layer.provideMerge(applicationLayer),
)

it("activates 10 MiB history plus 1 MiB Sentry, workspace, timer, notice and connector state through bounded owner-approved HTTP pages", async () => {
  const text = fixture("obsolete", "mixed")
  expect(new TextEncoder().encode(text).byteLength).toBeGreaterThan(
    10 * 1024 * 1024,
  )
  const prepared = await Effect.runPromise(
    prepareNativePagedImport(text, {
      workspaceId: "workspace",
      importId: "native-paged-import",
      sourceId: "normal-native",
      sessions: [0, 1].map((index) => ({
        sessionId: `original-session-${index}`,
        machineId,
        connectionId: "discord",
        actorId: "original-owner",
      })),
      timers: [{ plugin: "cron", name: "review#stable", machineId }],
      cronMachines: [{ name: "review", machineId }],
      cronTimezone: "UTC",
      connector: { connectionId: "discord", connectorId: machineId, machineId },
      notices: [
        {
          key: "original-notice",
          machineId,
          connectionId: "discord",
          threadId: "123",
          direct: false,
        },
      ],
      namespaces: [
        {
          table: "plugin_kv_sentry-alerts",
          expectedSql:
            'CREATE TABLE "plugin_kv_sentry-alerts" (id, value_type, value)',
          plugin: "sentry-alerts",
          scope: { _tag: "Machine", workspaceId: "workspace", machineId },
        },
      ],
      retained: [],
    }),
  )
  expect(prepared.manifest.pages.length).toBeGreaterThan(16)
  expect(
    prepared.manifest.pages.every(
      (page) => page.bytes <= OperationPageBytes && page.count <= 32,
    ),
  ).toBe(true)
  expect(prepared.manifest.coverage.mappedTables).toEqual(
    expect.arrayContaining([
      "sessions",
      "session_messages",
      "turns",
      "steers",
      "prompts",
      "commands",
      "session_updates",
    ]),
  )
  expect(prepared.manifest.application?.bytes).toBeLessThanOrEqual(
    5 * 1024 * 1024,
  )
  expect(prepared.manifest.application?.sourceDigest).not.toBe(
    prepared.manifest.sourceDigest,
  )
  expect(prepared.manifest.application?.targetCount).toBeGreaterThan(32)
  expect(prepared.manifest.pages.every((page) => page.weight <= 32)).toBe(true)
  for (const pageText of prepared.recordPages) {
    const page = await Effect.runPromise(
      Schema.decodeUnknownEffect(Schema.fromJsonString(preparedProtocol.Page))(
        pageText,
      ),
    )
    if (page.operations.some((operation) => "_tag" in operation))
      expect(page.operations).toHaveLength(1)
  }
  const owner = {
    workspaceId: prepared.manifest.workspaceId,
    importId: prepared.manifest.importId,
    planDigest: prepared.manifest.planDigest,
  }
  let interruptCommittedPage = true
  let interruptApplicationPage = true
  const interruptedTargets = Layer.effect(
    preparedProtocol.PagedTargets,
    Effect.gen(function* () {
      const targets = yield* preparedProtocol.PagedTargets
      return preparedProtocol.PagedTargets.of({
        apply: Effect.fnUntraced(function* (identity, operations, context) {
          yield* targets.apply(identity, operations, context)
          if (interruptCommittedPage) {
            interruptCommittedPage = false
            return yield* new ImportInvalid({ reason: "Target" })
          }
          if (
            interruptApplicationPage &&
            operations.some((operation) => "_tag" in operation)
          ) {
            interruptApplicationPage = false
            return yield* new ImportInvalid({ reason: "Target" })
          }
        }),
      })
    }),
  ).pipe(Layer.provide(actualPrepared))
  const app = Layer.mergeAll(actualPrepared, interruptedTargets, authentication)
  const run = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof app>>) =>
    Effect.runPromise(effect.pipe(Effect.provide(app)))
  type Action =
    | "begin"
    | "source"
    | "page"
    | "verify"
    | "apply"
    | "complete"
    | "application"
  const approved = (action: Action) =>
    OperatorApproval.make({
      decision: "Approved",
      purpose: ["begin", "source", "page", "application"].includes(action)
        ? "stage"
        : "activate",
      workspaceId: owner.workspaceId,
      importId: owner.importId,
      sourceDigest: prepared.manifest.sourceDigest,
      planDigest: owner.planDigest,
      acknowledgesNoLiveExecution: true,
    })
  const invoke = (request: Request) =>
    run(
      Effect.gen(function* () {
        const handle = yield* makePreparedImportHandler({
          allowedOrigins: ["https://owner.example"],
        })
        return yield* handle(request)
      }),
    )
  const post = async (
    action: Action,
    input: unknown,
    options: {
      readonly approval?: typeof OperatorApproval.Type
      readonly headers?: Readonly<Record<string, string>>
    } = {},
  ) => {
    const result = await invoke(
      new Request(`https://owner.example/api/import/prepared/${action}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(options.headers ?? { authorization: `Bearer ${ownerToken}` }),
        },
        body: JSON.stringify({
          input,
          approval: options.approval ?? approved(action),
        }),
      }),
    )
    if (result === undefined)
      throw new Error("Prepared HTTP route was not mounted")
    expect(result.headers.get("cache-control")).toBe("no-store")
    return result
  }
  await run(
    Effect.gen(function* () {
      yield* (yield* Machines).register(
        P.RegisterMachineInput.make({
          machineId,
          name: "Native paged import",
          capabilities: ["cron", "sentry-alerts"],
          credentialHash: "sha256:fixture",
        }),
      )
      yield* (yield* Connections).configure({
        workspaceId: "workspace",
        connectionId: "discord",
        connectorId: machineId,
        actorIds: ["original-owner"],
        expectedRevision: 0,
      })
    }),
  )
  expect(
    await invoke(new Request("https://owner.example/api/other")),
  ).toBeUndefined()
  expect((await post("begin", prepared.manifest, { headers: {} })).status).toBe(
    401,
  )
  expect(
    (
      await post("begin", prepared.manifest, {
        headers: { "cf-access-jwt-assertion": "prepared-dashboard" },
      })
    ).status,
  ).toBe(401)
  expect(
    (
      await post("begin", prepared.manifest, {
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "x-chad-machine-id": machineId,
        },
      })
    ).status,
  ).toBe(403)
  expect(
    (
      await post("begin", prepared.manifest, {
        headers: {
          authorization: `Bearer ${ownerToken}`,
          origin: "https://untrusted.example",
        },
      })
    ).status,
  ).toBe(403)
  expect(
    (await post("begin", prepared.manifest, { approval: approved("apply") }))
      .status,
  ).toBe(403)
  for (const approval of [
    { ...approved("begin"), workspaceId: "other-workspace" },
    { ...approved("begin"), importId: "other-import" },
    { ...approved("begin"), sourceDigest: "0".repeat(64) },
    {
      ...approved("begin"),
      planDigest: prepared.manifest.normalizedPlanDigest,
    },
  ])
    expect((await post("begin", prepared.manifest, { approval })).status).toBe(
      403,
    )
  expect((await post("begin", "x".repeat(2 * 1024 * 1024))).status).toBe(413)
  expect(
    (
      await invoke(
        new Request("https://owner.example/api/import/prepared/begin", {
          method: "GET",
          headers: { authorization: `Bearer ${ownerToken}` },
        }),
      )
    )?.status,
  ).toBe(405)
  expect(
    await run(
      Effect.gen(function* () {
        return yield* (yield* ImportGate).status
      }),
    ),
  ).toBeNull()
  expect(
    (
      await post("begin", prepared.manifest, {
        headers: {
          authorization: `Bearer ${ownerToken}`,
          origin: "https://owner.example",
        },
      })
    ).status,
  ).toBe(200)
  for (const [index, base64] of prepared.sourceChunks.entries()) {
    expect((await post("source", { ...owner, index, base64 })).status).toBe(200)
  }
  for (const [index, pageText] of prepared.recordPages.entries()) {
    expect(
      (await post("page", { ...owner, index, text: pageText })).status,
    ).toBe(200)
  }
  for (const [index, base64] of prepared.applicationChunks.entries()) {
    if (index === 0)
      expect(
        (
          await post("application", {
            ...owner,
            index,
            base64: `A${base64.slice(1)}`,
          })
        ).status,
      ).toBe(409)
    expect(
      (await post("application", { ...owner, index, base64 })).status,
    ).toBe(200)
  }
  for (const index of prepared.sourceChunks.keys()) {
    expect((await post("verify", { ...owner, index })).status).toBe(200)
  }
  expect((await post("complete", owner)).status).toBe(409)
  expect((await post("apply", { ...owner, index: 0 })).status).toBe(503)
  const db = drizzle(env.DB)
  const staged = await db
    .select()
    .from(T.sessions)
    .where(eq(T.sessions.sessionId, "original-session-0"))
  expect(staged).toHaveLength(1)
  const parseSnapshot = Schema.decodeUnknownEffect(
    Schema.fromJsonString(
      Schema.Struct({
        historyLength: Schema.Int,
        importPublication: Schema.Literals(["Staging", "Published"]),
        system: Schema.String,
        environment: Schema.Json,
        nativeState: Schema.Struct({
          sourceSessionId: Schema.String,
          generation: Schema.Int,
        }),
      }),
    ),
  )
  expect(
    await Effect.runPromise(parseSnapshot(staged[0]?.snapshot)),
  ).toMatchObject({
    historyLength: 0,
    importPublication: "Staging",
    system: "original-system-0",
  })
  expect(
    await run(
      Effect.gen(function* () {
        return yield* (yield* ImportGate).executionAllowed
      }),
    ),
  ).toBe(false)
  for (const index of prepared.recordPages.keys()) {
    const result = await post("apply", { ...owner, index })
    if (result.status === 503) {
      expect(prepared.manifest.pages[index]?.weight).toBe(32)
      expect(prepared.manifest.pages[index]?.count).toBe(1)
      expect((await post("apply", { ...owner, index: index + 1 })).status).toBe(
        409,
      )
      expect(
        await run(
          Effect.gen(function* () {
            return (yield* (yield* WorkspaceStore).read).tasks.length
          }),
        ),
      ).toBe(32)
      expect((await post("complete", owner)).status).toBe(409)
      expect((await post("apply", { ...owner, index })).status).toBe(200)
    } else {
      expect(result.status).toBe(200)
    }
  }
  const complete = await post("complete", owner)
  expect(complete.status).toBe(200)
  const receipt = await Effect.runPromise(
    Schema.decodeUnknownEffect(ImportReceipt)(await complete.json()),
  )
  expect(receipt).toMatchObject({
    sourceDigest: prepared.manifest.sourceDigest,
    planDigest: owner.planDigest,
    operationalSourceRows: 270,
    verifiedOperationalSourceRows: 270,
    historicalSourceRows: 3,
    tableCount: 14,
    operationalMigrationComplete: true,
    archiveVerified: true,
    liveHandoverAuthorized: false,
  })
  expect(await (await post("complete", owner)).json()).toEqual(receipt)
  expect(
    new Set(receipt.operational.map((entry) => entry.sourceStore)).size,
  ).toBe(13)
  await run(
    Effect.gen(function* () {
      const sessions = yield* Sessions
      expect(
        yield* sessions.get(P.SessionId.make("original-session-0")),
      ).toMatchObject({
        ended: true,
        successorId: "original-session-1",
        machineId,
      })
      expect(
        yield* sessions.get(P.SessionId.make("original-session-1")),
      ).toMatchObject({
        ended: false,
        successorId: null,
        machineId,
      })
      expect(
        yield* loadReceipt({
          workspaceId: owner.workspaceId,
          importId: owner.importId,
        }),
      ).toEqual(receipt)
      expect((yield* (yield* ImportGate).status)?.phase).toBe("CompletePaused")
      expect(yield* (yield* ImportGate).executionAllowed).toBe(false)
      expect((yield* (yield* WorkspaceStore).read).tasks).toHaveLength(35)
      const scope = M.Scope.make({
        _tag: "Machine",
        workspaceId: "workspace",
        machineId,
      })
      expect(
        (yield* (yield* PluginStore).get({
          scope,
          plugin: "sentry-alerts",
          key: "sentry/alerts/v2",
        }))?.value,
      ).toEqual({ _tag: "Json", content: sentry() })
      expect(
        (yield* (yield* ConnectionStore).get(
          {
            workspaceId: "workspace",
            connectorId: machineId,
          },
          { connectionId: "discord", shardId: "dfx-shard-state-0-1" },
        ))?.resume,
      ).toEqual({
        _tag: "Json",
        content: {
          resumeUrl: "wss://gateway.discord.gg",
          sequence: 1234,
          sessionId: "original-connector-resume",
        },
      })
      expect(
        yield* (yield* Notices).get(
          { workspaceId: "workspace", connectorId: machineId },
          {
            scope,
            key: "original-notice",
            connectionId: "discord",
          },
        ),
      ).toMatchObject({
        recordedAt: null,
        lastSentAt: null,
        delivery: { _tag: "Suppressed", reason: "recorded" },
      })
      expect(
        yield* (yield* PoolClients)
          .timers(timerId(machineId, "cron", "review#stable"))
          .inspect(),
      ).toMatchObject({
        desired: { at: 60000 },
        active: null,
        queued: [],
      })
      expect(
        yield* (yield* CronStore).get({
          workspaceId: "workspace",
          name: "review",
        }),
      ).toMatchObject({
        targetMachineId: machineId,
        job: { id: "stable", enabled: true },
      })
    }),
  )
  for (const index of [0, 1]) {
    const sessionId = `original-session-${index}`
    const row = (
      await db
        .select()
        .from(T.sessions)
        .where(eq(T.sessions.sessionId, sessionId))
    )[0]
    const snapshot = await Effect.runPromise(parseSnapshot(row?.snapshot))
    expect(snapshot).toMatchObject({
      importPublication: "Published",
      system: `original-system-${index}`,
      environment: { cwd: `/source/${index}` },
      nativeState: { sourceSessionId: sessionId, generation: index + 7 },
    })
    const wrappers: Array<Schema.Json> = []
    let after = -1
    for (;;) {
      const page = await db
        .select()
        .from(T.history)
        .where(
          and(
            eq(T.history.sessionId, sessionId),
            gt(T.history.sequence, after),
          ),
        )
        .orderBy(asc(T.history.sequence))
        .limit(4)
      if (page.length === 0) break
      for (const entry of page) {
        wrappers.push(
          await Effect.runPromise(
            Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(
              entry.message,
            ),
          ),
        )
        after = entry.sequence
      }
    }
    const decoded = await decodeHistory(wrappers)
    if (!decoded.ok)
      throw new Error(`Native history decode failed: ${decoded.reason}`)
    expect(decoded.value.slice(0, 128)).toEqual(
      Array.from({ length: 128 }, (_, offset) =>
        sourceMessage(index * 128 + offset),
      ),
    )
    expect(decoded.value).toHaveLength(index === 0 ? 128 : 129)
    expect(snapshot.historyLength).toBe(wrappers.length)
  }
  const requests = await db
    .select()
    .from(T.requests)
    .orderBy(asc(T.requests.requestKey))
  expect(
    requests.map((request) => [
      request.requestKey,
      request.turnId,
      request.sessionId,
      request.state,
    ]),
  ).toEqual([
    ["original-request-0", "original-turn-0", "original-session-0", "Finished"],
    ["original-request-1", "original-turn-1", "original-session-1", "Finished"],
  ])
  const provenance = await db
    .select()
    .from(sourceReceipts)
    .where(
      and(
        eq(sourceReceipts.workspaceId, owner.workspaceId),
        eq(sourceReceipts.importId, owner.importId),
      ),
    )
    .limit(300)
  for (const [kind, count] of Object.entries({
    sessions: 2,
    session_messages: 256,
    turns: 2,
    steers: 1,
    prompts: 1,
    commands: 1,
  })) {
    const entries = provenance.filter((entry) => entry.kind === kind)
    expect(entries).toHaveLength(count)
    expect(
      entries.every(
        (entry) => entry.planDigest === prepared.manifest.normalizedPlanDigest,
      ),
    ).toBe(true)
  }
  expect(
    provenance
      .filter((entry) => entry.kind === "turns")
      .map((entry) => [entry.sourceKey, entry.turnId, entry.sessionId])
      .sort(),
  ).toEqual([
    ["original-request-0", "original-turn-0", "original-session-0"],
    ["original-request-1", "original-turn-1", "original-session-1"],
  ])
  expect(await db.select().from(sourceUpdates)).toMatchObject([
    {
      sessionId: "original-session-1",
      sequence: 1,
      consumedBy: `import-history:${prepared.manifest.normalizedPlanDigest}`,
    },
  ])
}, 120000)

it("rejects application source slices beyond 5 MiB and unresolved mailbox mappings without false completion", async () => {
  const failure = await Effect.runPromise(
    prepareNativePagedImport(fixture("obsolete", "oversized"), {
      workspaceId: "workspace",
      importId: "unsupported-native",
      sourceId: "normal-native",
      sessions: [0, 1].map((index) => ({
        sessionId: `original-session-${index}`,
        machineId,
        connectionId: "discord",
        actorId: "original-owner",
      })),
      timers: [{ plugin: "cron", name: "review#stable", machineId }],
      cronMachines: [{ name: "review", machineId }],
      cronTimezone: "UTC",
      connector: { connectionId: "discord", connectorId: machineId, machineId },
      notices: [
        {
          key: "original-notice",
          machineId,
          connectionId: "discord",
          threadId: "123",
          direct: false,
        },
      ],
      retained: [],
      namespaces: [
        {
          table: "plugin_kv_sentry-alerts",
          expectedSql:
            'CREATE TABLE "plugin_kv_sentry-alerts" (id, value_type, value)',
          plugin: "sentry-alerts",
          scope: { _tag: "Machine", workspaceId: "workspace", machineId },
        },
      ],
    }).pipe(Effect.flip),
  )
  expect(failure).toMatchObject({
    reason: "Limit",
  })
  const unsafe = await Effect.runPromise(
    prepareNativePagedImport(fixture("unrecognized"), {
      workspaceId: "workspace",
      importId: "unsupported-mailbox",
      sourceId: "normal-native",
      sessions: [0, 1].map((index) => ({
        sessionId: `original-session-${index}`,
        machineId,
        connectionId: "discord",
        actorId: "original-owner",
      })),
      timers: [],
      retained: [],
      namespaces: [],
      reconciliations: [
        {
          table: "cluster_messages",
          key: "mailbox-row/0",
          disposition: "confirmed-cancelled",
          evidence: "Owner reconciled source work",
        },
      ],
    }).pipe(Effect.flip),
  )
  expect(unsafe).toMatchObject({
    reason: "Blocked",
    unsupportedTables: ["cluster_messages"],
  })
})
