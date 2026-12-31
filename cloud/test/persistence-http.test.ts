import { env } from "cloudflare:workers"
import { drizzle } from "drizzle-orm/d1"
import { Effect, Layer, Redacted, Schema } from "effect"
import { expect, it } from "vitest"
import {
  AccessTokens,
  Authentication,
  AuthenticationError,
  CredentialCrypto,
  MachineCredentials,
} from "../src/auth/Authentication.ts"
import { CredentialCryptoLive } from "../src/auth/Crypto.ts"
import { makePersistenceHandler } from "../src/persistence/Http.ts"
import * as Persistence from "../src/persistence/Live.ts"
import { Notice } from "../src/persistence/Notices.ts"
import { D1Binding } from "../src/storage/D1.ts"
import { machines as machineRecords } from "../src/execution/Tables.ts"
import { connectionPolicies } from "../src/connections/schema.ts"
import { connectionOwners } from "../src/persistence/schema.ts"

const ownerToken = "fixture-persistence-owner-token-".repeat(3)
const machineToken = "fixture-persistence-machine-token-".repeat(3)
const machines = Layer.effect(
  MachineCredentials,
  Effect.gen(function* () {
    const crypto = yield* CredentialCrypto
    const hash = yield* crypto.hash(Redacted.make(machineToken))
    return MachineCredentials.of({
      find: (machineId) =>
        Effect.succeed(
          ["desktop", "laptop", "revoked"].includes(machineId)
            ? { hash, revoked: machineId === "revoked" }
            : undefined,
        ),
    })
  }),
).pipe(Layer.provide(CredentialCryptoLive))
const authentication = Authentication.layer({
  ownerToken: Redacted.make(ownerToken),
}).pipe(
  Layer.provide(
    Layer.mergeAll(
      CredentialCryptoLive,
      machines,
      Layer.succeed(AccessTokens, {
        verify: () =>
          Effect.fail(new AuthenticationError({ reason: "unauthenticated" })),
      }),
    ),
  ),
)
const layer = Layer.mergeAll(Persistence.layer, authentication).pipe(
  Layer.provide(Layer.succeed(D1Binding, env.DB)),
)

it("enforces persistence HTTP scopes and connector ownership while owner-only archive export stays bounded", async () => {
  const handle = await Effect.runPromise(
    makePersistenceHandler.pipe(Effect.provide(layer)),
  )
  const call = async (path: string, body: unknown, machineId?: string) => {
    const response = await Effect.runPromise(
      handle(
        new Request(`https://chad.example/api/persistence/${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${machineId === undefined ? ownerToken : machineToken}`,
            ...(machineId === undefined
              ? {}
              : { "x-chad-machine-id": machineId }),
          },
          body: JSON.stringify(body),
        }),
      ),
    )
    if (response === undefined) throw new Error("Expected persistence response")
    expect(response.headers.get("cache-control")).toBe("no-store")
    const text = await response.text()
    expect(text).not.toContain(ownerToken)
    expect(text).not.toContain(machineToken)
    const value: unknown = JSON.parse(text)
    return { status: response.status, value }
  }
  const scope = {
    _tag: "Machine",
    workspaceId: "workspace",
    machineId: "desktop",
  }
  const provenance = {
    sourceStore: "plugin_kv_asphodel",
    sourceKey: "spool",
    sourceVersion: "legacy-v1",
    importId: null,
  }
  const mutation = {
    scope,
    plugin: "asphodel",
    key: "spool",
    expectedRevision: 0,
    value: { _tag: "Bytes", base64: "AP8=" },
    provenance,
  }
  expect(
    (await call("plugins/compare-and-set", mutation, "desktop")).status,
  ).toBe(200)
  const address = { scope, plugin: "asphodel", key: "spool" }
  expect((await call("plugins/get", address, "desktop")).value).toEqual({
    key: "spool",
    revision: 1,
    value: mutation.value,
    provenance,
  })
  expect((await call("plugins/get", address)).status).toBe(200)
  expect((await call("plugins/get", address, "laptop")).status).toBe(403)
  expect((await call("plugins/get", address, "revoked")).status).toBe(401)
  expect(
    (await call("plugins/compare-and-set", mutation, "desktop")).status,
  ).toBe(409)
  expect(
    (await call("plugins/compare-and-set", { ...mutation, execute: true }))
      .status,
  ).toBe(400)
  const workspaceScope = { _tag: "Workspace", workspaceId: "workspace" }
  expect(
    (
      await call(
        "plugins/compare-and-set",
        { ...mutation, scope: workspaceScope },
        "desktop",
      )
    ).status,
  ).toBe(403)
  expect(
    (
      await call(
        "plugins/get",
        { ...address, scope: workspaceScope },
        "desktop",
      )
    ).status,
  ).toBe(403)
  expect(
    (
      await call("plugins/compare-and-set", {
        ...mutation,
        scope: workspaceScope,
      })
    ).status,
  ).toBe(200)
  expect(
    (
      await call(
        "plugins/list",
        { scope, plugin: "asphodel", limit: 51 },
        "desktop",
      )
    ).status,
  ).toBe(400)
  expect(
    (
      await call(
        "plugins/list",
        { scope, plugin: "asphodel", limit: 1 },
        "desktop",
      )
    ).value,
  ).toEqual({
    items: [{ key: "spool", revision: 1, value: mutation.value, provenance }],
    next: null,
  })

  const owner = { workspaceId: "workspace", connectorId: "desktop" }
  const connection = { owner, connectionId: "discord", shardId: "0" }
  expect(
    (
      await call(
        "connections/designate",
        { owner, connectionId: "discord" },
        "desktop",
      )
    ).status,
  ).toBe(403)
  expect(
    (await call("connections/designate", { owner, connectionId: "discord" }))
      .status,
  ).toBe(200)
  const resume = {
    _tag: "Json",
    content: { sequence: 7, sessionId: "session" },
  }
  expect(
    (
      await call(
        "connections/update",
        { ...connection, expectedRevision: 0, resume },
        "desktop",
      )
    ).status,
  ).toBe(200)
  expect((await call("connections/get", connection, "desktop")).value).toEqual({
    connectionId: "discord",
    shardId: "0",
    revision: 1,
    resume,
  })
  expect((await call("connections/get", connection, "laptop")).status).toBe(403)
  expect(
    (
      await call(
        "connections/get",
        {
          ...connection,
          owner: { ...owner, connectorId: "laptop" },
        },
        "laptop",
      )
    ).status,
  ).toBe(403)
  expect((await call("connections/get", connection)).status).toBe(200)
  for (const shardId of ["timer-target/canonical", "timer-original/source"]) {
    const internal = { ...connection, shardId, expectedRevision: 0, resume }
    expect((await call("connections/update", internal, "desktop")).status).toBe(
      403,
    )
    expect(
      (await call("connections/get", { ...connection, shardId })).value,
    ).toBeNull()
    expect((await call("connections/update", internal)).status).toBe(200)
    expect(
      (
        await call(
          "connections/update",
          { ...internal, expectedRevision: 1 },
          "desktop",
        )
      ).status,
    ).toBe(403)
  }

  const noticeIntent = {
    owner,
    scope: workspaceScope,
    key: "usage-limit",
    text: "Fixture notice",
    target: { connectionId: "discord", threadId: "thread", direct: null },
    mode: "Raise",
  }
  expect(
    (await call("notices/record-intent", noticeIntent, "desktop")).status,
  ).toBe(403)
  expect(
    (
      await call(
        "notices/record-intent",
        {
          ...noticeIntent,
          scope,
          key: "desktop-condition",
        },
        "desktop",
      )
    ).status,
  ).toBe(200)
  expect(
    (
      await call(
        "notices/record-intent",
        {
          ...noticeIntent,
          scope: { ...scope, machineId: "laptop" },
          key: "foreign-condition",
        },
        "desktop",
      )
    ).status,
  ).toBe(403)
  const recordedNotice = await call("notices/record-intent", noticeIntent)
  expect(recordedNotice.status).toBe(200)
  const pendingNotice = Schema.decodeUnknownSync(Notice)(recordedNotice.value)
  const noticeAddress = {
    owner,
    scope: workspaceScope,
    key: "usage-limit",
    connectionId: "discord",
  }
  const reservation = {
    ...noticeAddress,
    generation: pendingNotice.generation,
    expectedRevision: pendingNotice.revision,
    reservationId: "http-send-1",
  }
  expect((await call("notices/reserve", reservation, "laptop")).status).toBe(
    403,
  )
  expect((await call("notices/reserve", reservation, "desktop")).value).toEqual(
    expect.objectContaining({
      _tag: "Granted",
      dispatch: {
        reservationId: "http-send-1",
        text: noticeIntent.text,
        target: noticeIntent.target,
      },
    }),
  )
  expect((await call("notices/reserve", reservation, "desktop")).value).toEqual(
    expect.objectContaining({ _tag: "AlreadyReserved" }),
  )
  const observation = {
    ...noticeAddress,
    generation: pendingNotice.generation,
    reservationId: "http-send-1",
    result: "Unknown",
  }
  expect(
    (await call("notices/acknowledge", observation, "desktop")).status,
  ).toBe(200)
  const reconciliation = {
    ...observation,
    result: "NotDelivered",
    evidence: "owner-verified-no-post",
  }
  expect(
    (await call("notices/resolve", reconciliation, "desktop")).status,
  ).toBe(403)
  const reconciled = await call("notices/resolve", reconciliation)
  expect(reconciled.status).toBe(200)
  const retryable = Schema.decodeUnknownSync(Notice)(reconciled.value)
  expect(
    (
      await call(
        "notices/reserve",
        {
          ...reservation,
          expectedRevision: retryable.revision,
          reservationId: "http-send-2",
        },
        "desktop",
      )
    ).status,
  ).toBe(200)
  expect(
    (
      await call(
        "notices/acknowledge",
        { ...observation, reservationId: "http-send-2", result: "Delivered" },
        "desktop",
      )
    ).status,
  ).toBe(200)
  expect(
    (
      await call(
        "notices/list",
        {
          owner,
          scope: workspaceScope,
          connectionId: "discord",
          phase: "Delivered",
          limit: 1,
        },
        "desktop",
      )
    ).value,
  ).toEqual(
    expect.objectContaining({
      items: [expect.objectContaining({ key: "usage-limit", attempts: 2 })],
      next: null,
    }),
  )

  const identity = { workspaceId: "workspace", importId: "fixture-import" }
  const source = {
    archiveVersion: 1,
    sourceId: "fixture-export",
    sourceVersion: "legacy-v1",
    exportedAt: 1,
    metadata: { _tag: "Json", content: { schema: 7 } },
  }
  expect(
    (await call("archive/register", { ...identity, source }, "desktop")).status,
  ).toBe(403)
  expect((await call("archive/register", { ...identity, source })).status).toBe(
    200,
  )
  const store = { ...identity, sourceStore: "chad_meta" }
  const record = {
    sourceKey: "a",
    sourceVersion: "legacy-v1",
    disposition: "source_metadata",
    payload: mutation.value,
    provenance: {
      ...provenance,
      sourceStore: store.sourceStore,
      sourceKey: "a",
      importId: identity.importId,
    },
  }
  expect((await call("archive/retain", { ...store, record })).status).toBe(200)
  expect(
    (
      await call("archive/retain", {
        ...store,
        record: {
          ...record,
          sourceKey: "b",
          provenance: { ...record.provenance, sourceKey: "b" },
        },
      })
    ).status,
  ).toBe(200)
  expect((await call("archive/export", { ...store, limit: 1 })).status).toBe(
    409,
  )
  expect((await call("archive/seal", identity, "desktop")).status).toBe(403)
  expect((await call("archive/seal", identity)).status).toBe(200)
  expect(
    (await call("archive/export", { ...store, limit: 1 }, "desktop")).status,
  ).toBe(403)
  expect((await call("archive/export", { ...store, limit: 1 })).value).toEqual({
    archiveVersion: 1,
    source,
    sourceStore: store.sourceStore,
    items: [record],
    next: "a",
  })
  expect((await call("archive/export", { ...store, limit: 51 })).status).toBe(
    400,
  )
  expect(
    (
      await call("plugins/compare-and-set", {
        ...mutation,
        value: { _tag: "Json", content: "x".repeat(128 * 1024) },
      })
    ).status,
  ).toBe(413)

  const unauthenticated = await Effect.runPromise(
    handle(
      new Request("https://chad.example/api/persistence/plugins/get", {
        method: "POST",
        body: "{}",
      }),
    ),
  )
  expect(unauthenticated?.status).toBe(401)
  expect(
    await Effect.runPromise(
      handle(new Request("https://chad.example/api/persistence/unknown")),
    ),
  ).toBeUndefined()
  const get = await Effect.runPromise(
    handle(
      new Request("https://chad.example/api/persistence/plugins/get", {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
    ),
  )
  expect(get?.status).toBe(405)
  expect(get?.headers.get("allow")).toBe("POST")
})

it("authenticates plugin event producers independently from connector delivery", async () => {
  const db = drizzle(env.DB)
  await db.insert(machineRecords).values({
    machineId: "desktop",
    name: "Desktop",
    capabilities: '["cron"]',
    credentialHash: "0".repeat(64),
    presence: "{}",
    lastSeenAt: 0,
  })
  await db.insert(connectionOwners).values({
    workspaceId: "workspace",
    connectionId: "discord",
    connectorId: "hetzner",
  })
  await db.insert(connectionPolicies).values({
    workspaceId: "workspace",
    connectionId: "discord",
    actorIds: '["discord:owner"]',
    producerMachineIds: '["desktop"]',
    revision: 1,
  })
  const handle = await Effect.runPromise(
    makePersistenceHandler.pipe(Effect.provide(layer)),
  )
  const event = {
    producer: {
      _tag: "Producer",
      workspaceId: "workspace",
      machineId: "desktop",
    },
    plugin: "cron",
    eventId: "job/run",
    text: "Paused job",
    target: {
      connectionId: "discord",
      threadId: "thread",
      actorId: "discord:owner",
    },
  }
  const call = (machineId: string, body: unknown) =>
    Effect.runPromise(
      handle(
        new Request("https://chad.example/api/persistence/notices/announce", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${machineToken}`,
            "x-chad-machine-id": machineId,
          },
          body: JSON.stringify(body),
        }),
      ),
    )
  expect((await call("laptop", event))?.status).toBe(403)
  expect((await call("desktop", { ...event, plugin: "other" }))?.status).toBe(
    403,
  )
  const accepted = await call("desktop", event)
  expect(accepted?.status).toBe(200)
  const notice = Schema.decodeUnknownSync(Notice)(await accepted?.json())
  expect(notice.delivery._tag).toBe("Pending")
  expect(notice.event?.eventId).toBe(event.eventId)
  const replay = await call("desktop", event)
  expect(await replay?.json()).toEqual(notice)
})
