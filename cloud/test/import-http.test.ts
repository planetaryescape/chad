import { env } from "cloudflare:workers"
import { SELF } from "cloudflare:test"
import { Effect, Layer, Redacted, Schema } from "effect"
import { expect, it } from "vitest"
import {
  AccessTokens,
  Authentication,
  AuthenticationError,
  MachineCredentials,
} from "../src/auth/Authentication.ts"
import { CredentialCryptoLive } from "../src/auth/Crypto.ts"
import { D1Binding } from "../src/storage/D1.ts"
import { layer as archives } from "../src/persistence/ImportArchive.ts"
import { layer as plugins } from "../src/persistence/PluginStore.ts"
import { layer as connections } from "../src/persistence/ConnectionStore.ts"
import { layer as workspace } from "../src/workspace/D1WorkspaceStore.ts"
import { WorkspaceStore } from "../src/workspace/WorkspaceStore.ts"
import { makeImportHandler, OperatorApproval } from "../src/import/Http.ts"
import { nativeTargets } from "../src/import/NativeTargets.ts"
import { gateLayer } from "../src/import/Gate.ts"
import { executionTargets } from "../src/import/ExecutionTargets.ts"
import { timerTargets } from "../src/import/TimerTargets.ts"
import { workspaceTargets } from "../src/import/WorkspaceTargets.ts"
import { noticeTargets } from "../src/import/ImportNotices.ts"
import { layer as pool } from "../src/entities/PoolClients.ts"
import { layer as cronStore } from "../src/cron/Store.ts"
import { layer as cronThreadAssignment } from "../src/entities/CronThreadAssignmentD1.ts"

const owner = "fixture-owner-token-not-real-123456789"
const settings = {
  workspaceId: "workspace",
  importId: "http-fixture",
  sourceId: "fixture",
  sessions: [],
  timers: [],
  connector: null,
  namespaces: [],
  retained: [],
}
const task = {
  id: "private-task",
  title: "Private fixture title",
  description: "Private fixture body",
  project: null,
  priority: 1,
  status: "todo",
  revision: 9,
  createdAt: 1,
  updatedAt: 2,
  sources: [],
}
function fixture() {
  const bytes = new TextEncoder().encode(
    JSON.stringify({ version: 1, tasks: [task] }),
  )
  const records = [
    [
      { type: "text", value: "workspace" },
      {
        type: "blob",
        value: Array.from(bytes, (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join(""),
      },
      { type: "integer", value: "0" },
    ],
  ]
  return JSON.stringify({
    format: "chad-sqlite-export",
    version: 1,
    provenance: {
      sourceFile: "private-fixture.sqlite",
      exportedAt: "2026-12-18T00:00:00Z",
      sqliteVersion: "3.53.0",
      userVersion: 0,
      schemaVersion: 1,
      snapshot: "sqlite-read-transaction",
    },
    schema: [
      {
        type: "table",
        name: "plugin_kv_todos",
        tableName: "plugin_kv_todos",
        sql: "CREATE TABLE plugin_kv_todos (id TEXT PRIMARY KEY, value BLOB, value_type INTEGER)",
      },
    ],
    tables: [
      {
        name: "plugin_kv_todos",
        columns: ["id", "value", "value_type"],
        records,
        rowCount: 1,
        recordBytes: new TextEncoder().encode(JSON.stringify(records[0]))
          .byteLength,
      },
    ],
  })
}
const persistence = Layer.mergeAll(
  archives,
  plugins,
  connections,
  workspace,
).pipe(Layer.provide(Layer.succeed(D1Binding, env.DB)))
const authentication = Authentication.layer({
  ownerToken: Redacted.make(owner),
  accessOwnerSubject: "fixture-owner",
}).pipe(
  Layer.provide(
    Layer.mergeAll(
      CredentialCryptoLive,
      Layer.succeed(MachineCredentials, {
        find: () => Effect.succeed(undefined),
      }),
      Layer.succeed(AccessTokens, {
        verify: (token) => {
          if (Redacted.value(token) === "fixture-dashboard")
            return Effect.succeed({ subject: "fixture-owner" })
          return Effect.fail(
            new AuthenticationError({ reason: "unauthenticated" }),
          )
        },
      }),
    ),
  ),
)
const app = Layer.merge(
  authentication,
  nativeTargets.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        executionTargets,
        timerTargets,
        workspaceTargets,
        noticeTargets,
      ).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            gateLayer.pipe(
              Layer.provideMerge(persistence),
              Layer.provideMerge(Layer.succeed(D1Binding, env.DB)),
            ),
            pool(SELF, Redacted.make("entities-proof")),
            cronStore.pipe(
              Layer.provide(cronThreadAssignment),
              Layer.provide(Layer.succeed(D1Binding, env.DB)),
            ),
            Layer.succeed(D1Binding, env.DB),
          ),
        ),
      ),
    ),
  ),
)
const call = (
  path: string,
  headers: Readonly<Record<string, string>>,
  body: unknown,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const handle = yield* makeImportHandler({
        allowedOrigins: ["https://owner.example"],
      })
      const result = yield* handle(
        new Request(`https://owner.example${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        }),
      )
      if (!result) throw new Error("Fixture import route missing")
      return result
    }).pipe(Effect.provide(app)),
  )

it("keeps import planning owner-only and does not expose source contents", async () => {
  const input = { text: fixture(), settings }
  expect((await call("/api/import/plan", {}, input)).status).toBe(401)
  expect(
    (
      await call(
        "/api/import/plan",
        { "cf-access-jwt-assertion": "fixture-dashboard" },
        input,
      )
    ).status,
  ).toBe(401)
  expect(
    (
      await call(
        "/api/import/plan",
        {
          authorization: `Bearer ${owner}`,
          "x-chad-machine-id": "machine-1",
        },
        input,
      )
    ).status,
  ).toBe(403)
  expect(
    (
      await call(
        "/api/import/plan",
        {
          authorization: `Bearer ${owner}`,
          origin: "https://other.example",
        },
        input,
      )
    ).status,
  ).toBe(403)
  const result = await call(
    "/api/import/plan",
    { authorization: `Bearer ${owner}` },
    input,
  )
  expect(result.status).toBe(200)
  expect(result.headers.get("cache-control")).toBe("no-store")
  const body = await result.text()
  expect(body).not.toContain(task.title)
  expect(body).not.toContain(task.description)
  expect(body).not.toContain("private-fixture.sqlite")
})

it("requires purpose-bound explicit approval before owner HTTP staging and activation", async () => {
  const text = fixture()
  const headers = { authorization: `Bearer ${owner}` }
  const planned = await call("/api/import/plan", headers, { text, settings })
  const identity = await Effect.runPromise(
    Schema.decodeUnknownEffect(
      Schema.Struct({
        sourceDigest: OperatorApproval.fields.sourceDigest,
        planDigest: OperatorApproval.fields.planDigest,
      }),
    )(await planned.json()),
  )
  const input = { text, settings, expectedPlanDigest: identity.planDigest }
  expect((await call("/api/import/stage", headers, input)).status).toBe(400)
  const approval = {
    decision: "Approved",
    purpose: "stage",
    workspaceId: settings.workspaceId,
    importId: settings.importId,
    ...identity,
    acknowledgesNoLiveExecution: true,
  }
  expect(
    (
      await call("/api/import/stage", headers, {
        ...input,
        approval: { ...approval, purpose: "activate" },
      })
    ).status,
  ).toBe(403)
  expect(
    (await call("/api/import/stage", headers, { ...input, approval })).status,
  ).toBe(200)
  const result = await call("/api/import/activate", headers, {
    ...input,
    approval: { ...approval, purpose: "activate" },
  })
  expect(result.status).toBe(200)
  const output: unknown = await result.json()
  expect(output).toMatchObject({
    state: "Activated",
    liveHandoverAuthorized: false,
  })
  const stored = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* WorkspaceStore).read
    }).pipe(Effect.provide(persistence)),
  )
  expect(stored.tasks).toEqual([{ ...task, due: null, repeat: null }])
  const activated = await Effect.runPromise(
    Schema.decodeUnknownEffect(
      Schema.Struct({
        receipt: Schema.Struct({
          receiptId: OperatorApproval.fields.planDigest,
        }),
      }),
    )(output),
  )
  const releaseIdentity = {
    workspaceId: settings.workspaceId,
    importId: settings.importId,
    ...identity,
    receiptId: activated.receipt.receiptId,
  }
  expect(
    (
      await call("/api/import/release", headers, {
        ...releaseIdentity,
        approval,
      })
    ).status,
  ).toBe(400)
  const releaseApproval = {
    ...releaseIdentity,
    decision: "Approved",
    purpose: "release",
    acknowledgesLiveExecution: true,
  }
  expect(
    (
      await call("/api/import/release", headers, {
        ...releaseIdentity,
        approval: { ...releaseApproval, planDigest: "c".repeat(64) },
      })
    ).status,
  ).toBe(403)
  const released = await call("/api/import/release", headers, {
    ...releaseIdentity,
    approval: releaseApproval,
  })
  expect(released.status).toBe(200)
  expect(await released.json()).toMatchObject({
    gate: { phase: "Open" },
    liveHandoverAuthorized: true,
  })
  expect(
    (
      await call("/api/import/release", headers, {
        ...releaseIdentity,
        approval: releaseApproval,
      })
    ).status,
  ).toBe(200)
})
