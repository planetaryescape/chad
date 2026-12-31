import { SELF } from "cloudflare:test"
import { env } from "cloudflare:workers"
import { and, eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Effect, Layer, Redacted, Schema } from "effect"
import { expect, it } from "vitest"
import { CredentialCrypto } from "../src/auth/Authentication.ts"
import { CredentialCryptoLive } from "../src/auth/Crypto.ts"
import { MachineContext, Page } from "../src/connections/MachineContext.ts"
import { connectionPolicies } from "../src/connections/schema.ts"
import { cronJobs } from "../src/cron/schema.ts"
import { seedMappingRows } from "../src/entities/TimerTargetsD1.ts"
import { layerD1 } from "../src/execution/D1.ts"
import * as P from "../src/execution/Protocol.ts"
import { executionRuntimeLive } from "../src/execution/Runtime.ts"
import { Machines, Sessions } from "../src/execution/Services.ts"
import { machines } from "../src/execution/Tables.ts"
import {
  connectionOwners,
  connectionRecords,
} from "../src/persistence/schema.ts"
import { D1Binding } from "../src/storage/D1.ts"
import worker from "../src/worker.ts"

const workspaceId = "metadata-workspace"
const ownerToken = "metadata-fixture-owner-".repeat(4)
const database = Layer.succeed(D1Binding, env.DB)
const services = Layer.mergeAll(
  layerD1,
  CredentialCryptoLive,
  MachineContext.layer,
).pipe(Layer.provideMerge(Layer.merge(database, executionRuntimeLive)))

it("discovers only current execution/production metadata without connector credentials, and pages it through the public Worker", async () => {
  const db = drizzle(env.DB)
  const ids = [
    "connector",
    "executor",
    "producer",
    "pinned",
    "cron",
    "unrelated",
    "revoked",
  ]
  const tokens = new Map<string, string>()
  await Effect.runPromise(
    Effect.gen(function* () {
      const registry = yield* Machines
      const crypto = yield* CredentialCrypto
      for (const id of ids) {
        const credential = yield* crypto.issue
        tokens.set(id, Redacted.value(credential.token))
        yield* registry.register({
          machineId: P.MachineId.make(id),
          name: id,
          capabilities: [],
          credentialHash: credential.hash,
        })
      }
      const sessions = yield* Sessions
      yield* sessions.create({
        machineId: P.MachineId.make("pinned"),
        sessionId: P.SessionId.make("older-session"),
        threadId: P.ThreadId.make("older-canonical-thread"),
      })
      yield* registry.revoke(P.MachineId.make("revoked"))
    }).pipe(Effect.provide(services)),
  )
  const definitions = [
    {
      connectionId: "a-execute",
      targetMachineId: "executor",
      producerMachineIds: [],
    },
    {
      connectionId: "b-produce",
      targetMachineId: "connector",
      producerMachineIds: ["producer"],
    },
    {
      connectionId: "c-pinned",
      targetMachineId: "pinned",
      producerMachineIds: [],
    },
    {
      connectionId: "d-unrelated",
      targetMachineId: "connector",
      producerMachineIds: [],
    },
    {
      connectionId: "e-execute",
      targetMachineId: "executor",
      producerMachineIds: [],
    },
  ]
  await db.insert(connectionOwners).values(
    definitions.map((definition) => ({
      workspaceId,
      connectionId: definition.connectionId,
      connectorId: "connector",
      ownershipGeneration: 2,
    })),
  )
  await db.insert(connectionPolicies).values(
    definitions.map((definition) => ({
      workspaceId,
      connectionId: definition.connectionId,
      targetMachineId: definition.targetMachineId,
      actorIds: JSON.stringify(["actor-one"]),
      producerMachineIds: JSON.stringify(definition.producerMachineIds),
      revision: 1,
    })),
  )
  await db.insert(connectionRecords).values(
    seedMappingRows(
      P.MachineId.make("connector"),
      {
        workspaceId,
        connectionId: "c-pinned",
        threadId: "older-discord-thread",
        actorId: "actor-one",
      },
      {
        sessionId: P.SessionId.make("older-session"),
        threadId: P.ThreadId.make("older-canonical-thread"),
      },
    ),
  )
  await db
    .update(connectionPolicies)
    .set({ targetMachineId: "connector", revision: 2 })
    .where(eq(connectionPolicies.connectionId, "c-pinned"))
  await db.insert(connectionRecords).values({
    workspaceId,
    connectionId: "a-execute",
    shardId: "gateway",
    connectorId: "connector",
    revision: 1,
    resume: JSON.stringify({
      _tag: "Json",
      content: {
        token: "private-discord-token",
        sessionId: "private-resume",
        oauth: "private-oauth",
      },
    }),
  })
  // A policy without a current designation must not establish membership.
  await db.insert(connectionPolicies).values({
    workspaceId: "orphan-workspace",
    connectionId: "orphan",
    actorIds: "[]",
    producerMachineIds: '["unrelated"]',
    targetMachineId: "unrelated",
    revision: 1,
  })

  const plans = new Map<string, unknown[]>()
  let contextStatements = 0
  const binding = new Proxy(env.DB, {
    get(target, key) {
      if (key === "prepare")
        return (text: string) =>
          new Proxy(target.prepare(text), {
            get(statement, property) {
              if (property === "bind")
                return (...values: unknown[]) => {
                  if (text.includes('"context_owner"')) {
                    contextStatements++
                    plans.set(text, values)
                  }
                  return statement.bind(...values)
                }
              const value = Reflect.get(statement, property, statement)
              return typeof value === "function" ? value.bind(statement) : value
            },
          })
      const value = Reflect.get(target, key, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
  const call = (
    id: string,
    body: unknown,
    headers: Record<string, string> = {},
    method = "POST",
  ) =>
    worker.fetch(
      new Request("https://chad.example/api/connections/machine-context", {
        method,
        headers: {
          authorization: `Bearer ${tokens.get(id)}`,
          "x-chad-machine-id": id,
          "content-type": "application/json",
          ...headers,
        },
        ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
      }),
      {
        DB: binding,
        OWNER_API_TOKEN: ownerToken,
        DASHBOARD_ORIGIN: "https://chad.example",
        CLUSTER_POOL: SELF,
        CLUSTER_GATEWAY_TOKEN: "entities-proof",
      },
    )
  const read = async (id: string, body: unknown) => {
    const response = await call(id, body)
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(response.status, await response.clone().text()).toBe(200)
    const value: unknown = await response.json()
    return Schema.decodeUnknownSync(Page, { onExcessProperty: "error" })(value)
  }
  const item = (
    connectionId: string,
    canExecute: boolean,
    canProduce: boolean,
    policyRevision = 1,
  ) => ({
    connectionId,
    platform: "discord",
    actorIds: ["actor-one"],
    policyRevision,
    ownershipGeneration: 2,
    canExecute,
    canProduce,
  })
  expect(await read("executor", { workspaceId, limit: 1 })).toEqual({
    workspaceId,
    machineId: "executor",
    items: [item("a-execute", true, false)],
    next: "a-execute",
  })
  expect(contextStatements).toBe(2)
  expect(
    await read("executor", { workspaceId, after: "a-execute", limit: 1 }),
  ).toEqual({
    workspaceId,
    machineId: "executor",
    items: [item("e-execute", true, false)],
    next: null,
  })
  expect(
    await read("executor", { workspaceId, after: "z-final", limit: 50 }),
  ).toEqual({
    workspaceId,
    machineId: "executor",
    items: [],
    next: null,
  })
  expect((await read("producer", { workspaceId, limit: 50 })).items).toEqual([
    item("b-produce", false, true),
  ])
  expect((await read("pinned", { workspaceId, limit: 50 })).items).toEqual([
    item("c-pinned", true, false, 2),
  ])
  const privateView = JSON.stringify(
    await read("executor", { workspaceId, limit: 50 }),
  )
  expect(contextStatements).toBe(12)
  for (const secret of [
    "private-discord-token",
    "private-resume",
    "private-oauth",
    "resume",
    "credentialHash",
    "producerMachineIds",
    "connectorId",
  ])
    expect(privateView).not.toContain(secret)

  for (const id of ["unrelated", "cron"])
    expect((await call(id, { workspaceId, limit: 50 })).status).toBe(403)
  expect(
    (await call("unrelated", { workspaceId: "orphan-workspace", limit: 50 }))
      .status,
  ).toBe(403)
  expect(
    (await call("executor", { workspaceId: "foreign-workspace", limit: 50 }))
      .status,
  ).toBe(403)
  expect((await call("revoked", { workspaceId, limit: 50 })).status).toBe(401)
  expect(
    (
      await call(
        "executor",
        { workspaceId, limit: 50 },
        { "x-chad-machine-id": "producer" },
      )
    ).status,
  ).toBe(401)
  expect(
    (
      await call(
        "executor",
        { workspaceId, limit: 50 },
        { authorization: `Bearer ${ownerToken}` },
      )
    ).status,
  ).toBe(401)
  expect(
    (
      await call(
        "executor",
        { workspaceId, limit: 50 },
        { "x-chad-client-id": "client" },
      )
    ).status,
  ).toBe(401)
  for (const body of [
    { workspaceId, limit: 0 },
    { workspaceId, limit: 51 },
    { workspaceId, limit: 1.5 },
    { workspaceId, limit: 1, machineId: "producer" },
  ])
    expect((await call("executor", body)).status).toBe(400)
  expect((await call("executor", {}, {}, "GET")).status).toBe(405)
  expect(
    (await call("executor", {}, { "content-type": "text/plain" })).status,
  ).toBe(415)
  expect(
    (await call("executor", { padding: "x".repeat(17 * 1024) })).status,
  ).toBe(413)

  // Cron definitions carry a workspace and Discord thread, not a connection.
  // Discovery must not turn this workspace-level execution relevance into production.
  await db.insert(cronJobs).values({
    workspaceId,
    name: "daily",
    jobId: "daily-id",
    targetMachineId: "cron",
    timezone: "UTC",
    revision: 1,
    enabled: true,
    job: JSON.stringify({
      id: "daily-id",
      name: "daily",
      prompt: "private prompt",
      at: 1000,
      thread: "discord:unseen-thread",
      enabled: true,
      notify: false,
      failures: 0,
    }),
  })
  const cronPage = await read("cron", { workspaceId, limit: 50 })
  expect(cronPage.items).toHaveLength(5)
  expect(
    cronPage.items.every((entry) => entry.canExecute && !entry.canProduce),
  ).toBe(true)
  await db
    .update(cronJobs)
    .set({ jobId: null })
    .where(eq(cronJobs.name, "daily"))
  expect((await call("cron", { workspaceId, limit: 50 })).status).toBe(403)

  // The original combined runtime retains both roles without separate grants.
  await db.insert(connectionOwners).values({
    workspaceId: "legacy-workspace",
    connectionId: "legacy",
    connectorId: "connector",
    ownershipGeneration: 1,
  })
  expect(
    await read("connector", { workspaceId: "legacy-workspace", limit: 50 }),
  ).toEqual({
    workspaceId: "legacy-workspace",
    machineId: "connector",
    items: [
      {
        connectionId: "legacy",
        platform: "discord",
        actorIds: [],
        policyRevision: 0,
        ownershipGeneration: 1,
        canExecute: true,
        canProduce: true,
      },
    ],
    next: null,
  })

  await db
    .update(machines)
    .set({ revoked: true })
    .where(eq(machines.machineId, "executor"))
  expect((await call("executor", { workspaceId, limit: 50 })).status).toBe(401)
  const direct = await Effect.runPromise(
    Effect.gen(function* () {
      const context = yield* MachineContext
      return yield* context
        .read(P.MachineId.make("executor"), { workspaceId, limit: 50 })
        .pipe(Effect.flip)
    }).pipe(Effect.provide(services)),
  )
  expect(direct.reason).toBe("forbidden")
  // Retained policy/mapping rows do not survive removal of the designation.
  await db
    .delete(connectionOwners)
    .where(
      and(
        eq(connectionOwners.workspaceId, workspaceId),
        eq(connectionOwners.connectionId, "c-pinned"),
      ),
    )
  expect((await call("pinned", { workspaceId, limit: 50 })).status).toBe(403)

  const details: string[] = []
  for (const [text, values] of plans) {
    const result = await env.DB.prepare(`EXPLAIN QUERY PLAN ${text}`)
      .bind(...values)
      .all<{ detail: string }>()
    details.push(...result.results.map((row) => row.detail))
  }
  expect(
    details.some((detail) =>
      /SEARCH context_owner USING (?:COVERING )?INDEX sqlite_autoindex_persistence_connection_owners_1/.test(
        detail,
      ),
    ),
  ).toBe(true)
  expect(
    details.some((detail) =>
      /SCAN (?:context_owner|execution_sessions|persistence_connection_records|cron_jobs)(?: |$)/.test(
        detail,
      ),
    ),
  ).toBe(false)
  expect(
    details.some((detail) => /USE TEMP B-TREE FOR ORDER BY/.test(detail)),
  ).toBe(false)
  console.info(
    "Machine context query plan indexes:",
    [...new Set(details.filter((detail) => detail.startsWith("SEARCH ")))].join(
      "; ",
    ),
  )
}, 30000)
