import { env } from "cloudflare:workers"
import { eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Effect, Layer, Redacted, Schema } from "effect"
import { expect, it } from "vitest"
import {
  Authentication,
  AuthenticationError,
} from "../src/auth/Authentication.ts"
import {
  ClientAuthentication,
  ClientPrincipal,
} from "../src/auth/ClientCredentials.ts"
import { connectionPolicies } from "../src/connections/schema.ts"
import {
  attempts,
  machines,
  requests,
  sessions,
} from "../src/execution/Tables.ts"
import * as Chat from "../src/persistence/ChatOperations.ts"
import { makePersistenceHandler } from "../src/persistence/Http.ts"
import * as Persistence from "../src/persistence/Live.ts"
import {
  chatOperations,
  connectionOwners,
  connectionRecords,
} from "../src/persistence/schema.ts"
import { D1Binding } from "../src/storage/D1.ts"

const denied = () =>
  Effect.fail(new AuthenticationError({ reason: "unauthenticated" }))
const fixtureToken = "chat-operation-fixture-only"
const auth = Layer.succeed(Authentication, {
  owner: () => denied(),
  machine: (credentials) =>
    credentials.machineId !== undefined &&
    credentials.bearer !== undefined &&
    Redacted.value(credentials.bearer) === fixtureToken
      ? Effect.succeed({
          _tag: "Machine",
          machineId: credentials.machineId,
        } as const)
      : denied(),
  dashboard: () => denied(),
})
const clients = Layer.succeed(ClientAuthentication, {
  verify: (credentials) => {
    if (
      credentials.bearer === undefined ||
      Redacted.value(credentials.bearer) !== fixtureToken
    )
      return denied()
    const generation = credentials.clientId === "replacement" ? 2 : 1
    const grant =
      credentials.clientId === "workspace"
        ? { _tag: "Workspace" }
        : {
            _tag: "Connector",
            workspaceId: "workspace",
            connectorId: "hetzner",
            connectionIds: ["discord"],
            ownershipGeneration: generation,
          }
    return Schema.decodeUnknownEffect(ClientPrincipal)({
      _tag: "Client",
      clientId: credentials.clientId,
      grants: [grant],
    }).pipe(
      Effect.mapError(
        () => new AuthenticationError({ reason: "unauthenticated" }),
      ),
    )
  },
})
const owner = {
  workspaceId: "workspace",
  connectorId: "hetzner",
  ownershipGeneration: 1,
}
const input = Schema.decodeUnknownSync(Chat.Request)({
  version: 1,
  id: "operation-a",
  execution: {
    sessionId: "session",
    requestKey: "request",
    turnId: "turn",
    attemptId: "attempt",
    machine: { machineId: "desktop", incarnationId: "incarnation" },
  },
  target: {
    workspaceId: "workspace",
    connectionId: "discord",
    threadId: "provider-thread",
    actorId: "actor",
  },
  operation: { _tag: "post", markdown: "From the executor" },
})
const address = {
  workspaceId: "workspace",
  id: input.id,
  connectionId: "discord",
}
const list = {
  owner,
  workspaceId: "workspace",
  connectionId: "discord",
  phase: "Pending",
  limit: 2,
}
const result = {
  _tag: "post",
  id: "provider-message",
  thread: { platform: "discord", id: "provider-thread" },
  timestamp: 12345,
}

const seed = async () => {
  const db = drizzle(env.DB)
  await db.insert(machines).values({
    machineId: "desktop",
    name: "Desktop",
    capabilities: "[]",
    credentialHash: "0".repeat(64),
    incarnationId: "incarnation",
    presence: "Connected",
    lastSeenAt: 0,
  })
  await db.insert(sessions).values({
    sessionId: "session",
    threadId: "canonical-thread",
    machineId: "desktop",
  })
  await db.insert(requests).values({
    requestKey: "request",
    sessionId: "session",
    turnId: "turn",
    state: "Running",
    createdAt: 0,
    payload: JSON.stringify({
      _tag: "Message",
      source: "chat:discord",
      text: "Hello",
      metadata: {
        _tag: "ChatSource",
        version: 1,
        connection: "discord",
        platform: "discord",
        threadId: "provider-thread",
        messageId: "incoming",
        actorId: "actor",
        attachments: [],
      },
    }),
  })
  await db.insert(attempts).values({
    attemptId: "attempt",
    sessionId: "session",
    requestKey: "request",
    turnId: "turn",
    machineId: "desktop",
    incarnationId: "incarnation",
    claimOperationId: "claim",
    state: "Running",
    createdAt: 0,
  })
  await db
    .insert(connectionOwners)
    .values({ ...owner, connectionId: "discord" })
  await db.insert(connectionPolicies).values({
    workspaceId: "workspace",
    connectionId: "discord",
    actorIds: '["actor","other-allowed-actor"]',
    producerMachineIds: '["desktop"]',
    revision: 1,
  })
  await db.insert(connectionRecords).values({
    workspaceId: "workspace",
    connectionId: "discord",
    shardId: "timer-target/canonical-thread",
    connectorId: "hetzner",
    revision: 1,
    resume: JSON.stringify({
      _tag: "Json",
      content: {
        version: 1,
        target: input.target,
        canonicalThreadId: "canonical-thread",
        baseSessionId: "session",
      },
    }),
  })
}

const make = async (binding = env.DB) => {
  const layer = Layer.mergeAll(auth, clients, Persistence.layer).pipe(
    Layer.provide(Layer.succeed(D1Binding, binding)),
  )
  const handle = await Effect.runPromise(
    makePersistenceHandler.pipe(Effect.provide(layer)),
  )
  return async (operation: string, body: unknown, identity = "desktop") => {
    const client = ["connector", "workspace", "replacement"].includes(identity)
    const response = await Effect.runPromise(
      handle(
        new Request(`https://chad.example/api/persistence/chat/${operation}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${fixtureToken}`,
            [client ? "x-chad-client-id" : "x-chad-machine-id"]: identity,
          },
          body: JSON.stringify(body),
        }),
      ).pipe(Effect.provide(layer)),
    )
    if (response === undefined) throw new Error("Expected chat route")
    const text = await response.text()
    expect(text).not.toContain(fixtureToken)
    return { status: response.status, value: JSON.parse(text) as unknown }
  }
}

it("binds operations to admitted running work and reserves provider effects once across lost acknowledgements and connector replacement", async () => {
  await seed()
  const db = drizzle(env.DB)
  const call = await make()
  expect((await call("enqueue", input, "connector")).status).toBe(403)
  expect((await call("enqueue", input, "workspace")).status).toBe(403)
  expect((await call("enqueue", input, "other-machine")).status).toBe(403)
  for (const change of [
    { execution: { ...input.execution, requestKey: "other-request" } },
    { execution: { ...input.execution, turnId: "other-turn" } },
    {
      execution: {
        ...input.execution,
        machine: { ...input.execution.machine, incarnationId: "old" },
      },
    },
    { target: { ...input.target, actorId: "other-allowed-actor" } },
    { target: { ...input.target, workspaceId: "other-workspace" } },
    { target: { ...input.target, threadId: "other-thread" } },
  ])
    expect((await call("enqueue", { ...input, ...change })).status).toBe(403)
  const pending = await call("enqueue", input)
  expect(pending.status).toBe(200)
  expect(pending.value).toMatchObject({
    phase: "Pending",
    revision: 1,
    result: null,
  })
  expect(await call("enqueue", input)).toEqual(pending)
  expect(
    (
      await call("enqueue", {
        ...input,
        operation: { _tag: "delete", messageId: "other" },
      })
    ).status,
  ).toBe(409)
  expect((await call("deliveries", list, "desktop")).status).toBe(403)
  expect((await call("deliveries", list, "connector")).value).toMatchObject({
    items: [pending.value],
    next: null,
  })
  const reserve = {
    ...address,
    owner,
    expectedRevision: 1,
    reservationId: "send-once",
  }
  const reserved = await Promise.all([
    call("reserve", reserve, "connector"),
    call(
      "reserve",
      { ...reserve, reservationId: "competing-sender" },
      "connector",
    ),
  ])
  const outcomes = reserved.map((item) =>
    Schema.decodeUnknownSync(
      Schema.Struct({
        _tag: Schema.Literals(["Granted", "Unavailable"]),
        record: Chat.Record,
      }),
    )(item.value),
  )
  expect(outcomes.map((item) => item._tag).sort()).toEqual([
    "Granted",
    "Unavailable",
  ])
  const granted = outcomes.find((item) => item._tag === "Granted")
  if (granted === undefined) throw new Error("Missing granted reservation")
  const completion = {
    ...address,
    owner,
    reservationId: granted.record.reservationId,
    result,
  }
  expect(
    (
      await call(
        "complete",
        { ...completion, result: { _tag: "delete" } },
        "connector",
      )
    ).status,
  ).toBe(400)
  expect(
    (
      await call(
        "complete",
        {
          ...completion,
          result: {
            ...result,
            thread: { platform: "discord", id: "elsewhere" },
          },
        },
        "connector",
      )
    ).status,
  ).toBe(400)
  expect(
    (
      await call(
        "complete",
        {
          ...completion,
          result: {
            _tag: "Failed",
            reason: "Transport",
            retry: "uncertain",
            cause: "private",
          },
        },
        "connector",
      )
    ).status,
  ).toBe(400)
  const completed = await call("complete", completion, "connector")
  expect(completed.status).toBe(200)
  expect(completed.value).toMatchObject({
    phase: "Succeeded",
    result,
    revision: 3,
  })
  expect(await call("complete", completion, "connector")).toEqual(completed)
  expect((await call("reserve", reserve, "connector")).value).toMatchObject({
    _tag: "Unavailable",
  })
  const get = {
    workspaceId: "workspace",
    id: input.id,
    execution: input.execution,
  }
  expect((await call("get", get)).value).toEqual(completed.value)
  expect((await call("get", get, "connector")).status).toBe(403)
  const thread = result.thread
  const parent = { platform: "discord", id: "parent-channel" }
  const message = {
    id: "provider-thread",
    thread: parent,
    author: { id: "author", isBot: false, isSelf: false },
    text: "Thread starter",
    mentions: [],
    attachments: [],
    timestamp: 1234,
    raw: {},
  }
  for (const [id, messageThread] of [
    ["parent-opener", parent],
    ["forum-opener", thread],
  ] as const) {
    expect(
      (await call("enqueue", { ...input, id, operation: { _tag: "opener" } }))
        .status,
    ).toBe(200)
    expect(
      (await call("reserve", { ...reserve, id }, "connector")).status,
    ).toBe(200)
    const readCompletion = {
      ...completion,
      id,
      reservationId: reserve.reservationId,
      result: {
        _tag: "opener",
        message: { ...message, thread: messageThread },
        parent,
      },
    }
    for (const invalid of [
      { ...message, id: "unrelated-message", thread: messageThread },
      { ...message, thread: { platform: "discord", id: "unrelated-channel" } },
    ])
      expect(
        (
          await call(
            "complete",
            {
              ...readCompletion,
              result: { ...readCompletion.result, message: invalid },
            },
            "connector",
          )
        ).status,
      ).toBe(400)
    const saved = await call("complete", readCompletion, "connector")
    expect(saved.status).toBe(200)
    expect(saved.value).toMatchObject({
      phase: "Succeeded",
      result: readCompletion.result,
    })
    expect(await call("complete", readCompletion, "connector")).toEqual(saved)
  }
  const history = {
    ...input,
    id: "history",
    operation: {
      _tag: "history",
      direction: "forward",
      from: "exclusive",
      limit: 3,
    },
  }
  expect((await call("enqueue", history)).status).toBe(200)
  expect(
    (await call("reserve", { ...reserve, id: history.id }, "connector")).status,
  ).toBe(200)
  const reply = { ...message, id: "reply", thread }
  const page = {
    _tag: "history",
    messages: [message, reply],
    next: "reply",
    parent,
  }
  const historyCompletion = {
    ...completion,
    id: history.id,
    reservationId: reserve.reservationId,
    result: page,
  }
  for (const invalid of [
    { ...page, messages: [message, message], next: message.id },
    {
      ...page,
      messages: [message, { ...reply, id: "exclusive" }],
      next: "exclusive",
    },
    { ...page, messages: [message, { ...reply, thread: parent }] },
    { ...page, next: message.id },
    { ...page, messages: [] },
    {
      ...page,
      messages: [
        message,
        reply,
        { ...reply, id: "third" },
        { ...reply, id: "fourth" },
      ],
      next: "fourth",
    },
  ])
    expect(
      (
        await call(
          "complete",
          { ...historyCompletion, result: invalid },
          "connector",
        )
      ).status,
    ).toBe(400)
  const savedHistory = await call("complete", historyCompletion, "connector")
  expect(savedHistory.status).toBe(200)
  expect(savedHistory.value).toMatchObject({ phase: "Succeeded", result: page })
  expect((await call("get", { ...get, id: history.id })).value).toEqual(
    savedHistory.value,
  )
  await call("enqueue", { ...input, id: "interrupted" })
  await call("reserve", { ...reserve, id: "interrupted" }, "connector")
  await db.update(connectionOwners).set({ ownershipGeneration: 2 })
  expect(
    (await call("reserve", { ...reserve, id: "interrupted" }, "connector"))
      .status,
  ).toBe(403)
  expect(
    (
      await call(
        "reserve",
        {
          ...reserve,
          id: "interrupted",
          owner: { ...owner, ownershipGeneration: 2 },
        },
        "replacement",
      )
    ).value,
  ).toMatchObject({ _tag: "Unavailable", record: { phase: "Reserved" } })
  expect(
    (
      await call(
        "complete",
        {
          ...completion,
          id: "interrupted",
          owner: { ...owner, ownershipGeneration: 2 },
        },
        "replacement",
      )
    ).status,
  ).toBe(409)
  await db.update(machines).set({ incarnationId: "new-incarnation" })
  expect((await call("get", get)).status).toBe(403)
  expect((await call("complete", completion, "connector")).status).toBe(403)
  expect(
    (await db.select().from(chatOperations)).map((row) => [row.id, row.phase]),
  ).toEqual([
    [input.id, "Succeeded"],
    ["parent-opener", "Succeeded"],
    ["forum-opener", "Succeeded"],
    ["history", "Succeeded"],
    ["interrupted", "Reserved"],
  ])
})

it("rechecks execution, producer approval and connector tenure at SQL writes and uses bounded indexed pages", async () => {
  await seed()
  const db = drizzle(env.DB)
  let beforeWrite: (() => Promise<void>) | undefined
  let statements = 0
  let lastQuery: { text: string; values: unknown[] } | undefined
  const binding: D1Database = {
    prepare: (text) => {
      statements++
      return new Proxy(env.DB.prepare(text), {
        get: (statement, key) => {
          if (key !== "bind") return Reflect.get(statement, key, statement)
          return (...values: unknown[]) => {
            lastQuery = { text, values }
            return new Proxy(statement.bind(...values), {
              get: (bound, key) => {
                if (key !== "raw") return Reflect.get(bound, key, bound)
                return async (...args: Parameters<typeof bound.raw>) => {
                  if (
                    /^(insert into|update) "persistence_chat_operations"/i.test(
                      text,
                    )
                  ) {
                    const interrupt = beforeWrite
                    beforeWrite = undefined
                    await interrupt?.()
                  }
                  return bound.raw(...args)
                }
              },
            })
          }
        },
      })
    },
    batch: <T>(queries: D1PreparedStatement[]) => env.DB.batch<T>(queries),
    exec: (text) => env.DB.exec(text),
    withSession: (constraint) => env.DB.withSession(constraint),
    dump: () => env.DB.dump(),
  }
  const call = await make(binding)
  const restore = async () => {
    await db.update(connectionPolicies).set({
      producerMachineIds: '["desktop"]',
      actorIds: '["actor","other-allowed-actor"]',
    })
    await db
      .update(machines)
      .set({ revoked: false, incarnationId: "incarnation" })
    await db.update(attempts).set({ state: "Running" })
    await db.update(sessions).set({ ended: false })
    await db.update(connectionOwners).set({ ownershipGeneration: 1 })
  }
  const changes = [
    async () => {
      await db.update(connectionPolicies).set({ producerMachineIds: "[]" })
    },
    async () => {
      await db.update(machines).set({ revoked: true })
    },
    async () => {
      await db.update(machines).set({ incarnationId: "replacement" })
    },
    async () => {
      await db.update(attempts).set({ state: "Interrupted" })
    },
    async () => {
      await db.update(sessions).set({ ended: true })
    },
    async () => {
      await db.update(connectionPolicies).set({ actorIds: "[]" })
    },
  ]
  for (const change of changes) {
    await restore()
    beforeWrite = change
    expect((await call("enqueue", input)).status).toBe(403)
    expect(beforeWrite).toBeUndefined()
    expect(await db.select().from(chatOperations)).toEqual([])
  }
  await restore()
  for (const id of ["a", "b", "c"])
    expect((await call("enqueue", { ...input, id })).status).toBe(200)
  for (const limit of [1, 2, 3, 4]) {
    statements = 0
    const page = await call(
      "deliveries",
      { ...list, limit, after: "a" },
      "connector",
    )
    expect(page.value).toMatchObject({
      items:
        limit === 1
          ? [{ request: { id: "b" } }]
          : [{ request: { id: "b" } }, { request: { id: "c" } }],
      next: limit === 1 ? "b" : null,
    })
    expect(statements).toBe(1)
    if (lastQuery === undefined) throw new Error("Missing query")
    const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${lastQuery.text}`)
      .bind(...lastQuery.values)
      .all()
    expect(JSON.stringify(plan)).toContain("persistence_chat_delivery_page")
    expect(JSON.stringify(plan)).not.toContain("USE TEMP B-TREE")
  }
  const reserve = {
    ...address,
    id: "a",
    owner,
    expectedRevision: 1,
    reservationId: "reserved",
  }
  for (const change of [
    ...changes,
    async () => {
      await db.update(connectionOwners).set({ ownershipGeneration: 2 })
    },
  ]) {
    await restore()
    beforeWrite = change
    expect((await call("reserve", reserve, "connector")).status).toBe(403)
    expect(beforeWrite).toBeUndefined()
    expect(
      (
        await db.select().from(chatOperations).where(eq(chatOperations.id, "a"))
      )[0]?.phase,
    ).toBe("Pending")
  }
  await restore()
  expect((await call("reserve", reserve, "connector")).status).toBe(200)
  for (const change of [
    ...changes,
    async () => {
      await db.update(connectionOwners).set({ ownershipGeneration: 2 })
    },
  ]) {
    await restore()
    beforeWrite = change
    expect(
      (
        await call(
          "complete",
          { ...reserve, expectedRevision: undefined, result },
          "connector",
        )
      ).status,
    ).toBe(403)
    expect(beforeWrite).toBeUndefined()
    expect(
      (
        await db.select().from(chatOperations).where(eq(chatOperations.id, "a"))
      )[0]?.phase,
    ).toBe("Reserved")
  }
})
