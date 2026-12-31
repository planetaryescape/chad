import { SELF } from "cloudflare:test"
import { env } from "cloudflare:workers"
import { eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Context, Effect, Layer, Redacted, Ref, Schema, Scope } from "effect"
import { expect, it } from "vitest"
import { timerId } from "../../src/TimerIdentity.ts"
import { AdminRuntime, serviceLayer } from "../src/admin/Service.ts"
import { makeAdminHandler } from "../src/admin/Http.ts"
import * as M from "../src/admin/Model.ts"
import {
  AccessTokens,
  Authentication,
  AuthenticationError,
  CredentialCrypto,
} from "../src/auth/Authentication.ts"
import { CredentialCryptoLive } from "../src/auth/Crypto.ts"
import { MachineCredentialsLive } from "../src/auth/Machines.ts"
import { connectionPolicies } from "../src/connections/schema.ts"
import { PoolClients, layer as poolLayer } from "../src/entities/PoolClients.ts"
import { Save } from "../src/entities/TimerProtocol.ts"
import { layerD1 } from "../src/execution/D1.ts"
import * as P from "../src/execution/Protocol.ts"
import {
  Execution,
  ExecutionRuntime,
  Machines,
  Sessions,
} from "../src/execution/Services.ts"
import { ConnectionStore } from "../src/persistence/ConnectionStore.ts"
import { connectionOwners } from "../src/persistence/schema.ts"
import * as Persistence from "../src/persistence/Live.ts"
import { PluginStore } from "../src/persistence/PluginStore.ts"
import type {
  Scope as PersistenceScope,
  Payload,
} from "../src/persistence/Model.ts"
import { D1Binding } from "../src/storage/D1.ts"
import * as Source from "../src/import/Source.ts"

const now = Date.UTC(2030, 3, 2, 2)
const ownerToken = "admin-owner-fixture-".repeat(4)
const machine = P.MachineId.make("admin-machine")
const otherMachine = P.MachineId.make("other-machine")
const incarnation = P.IncarnationId.make("admin-process")
const workspaceId = "workspace-a"
const origin = "https://dashboard.example.com"
const provenance = {
  sourceStore: "fixture",
  sourceKey: "key",
  sourceVersion: "1",
  importId: null,
}
const scope = {
  _tag: "Machine",
  workspaceId,
  machineId: machine,
} satisfies PersistenceScope

const fixture = Effect.gen(function* () {
  const time = yield* Ref.make(now)
  const sequence = yield* Ref.make(0)
  const database = Layer.succeed(D1Binding, env.DB)
  const execution = layerD1.pipe(
    Layer.provide(
      Layer.mergeAll(
        database,
        Layer.succeed(ExecutionRuntime, {
          now: Ref.get(time),
          nextAttemptId: Ref.updateAndGet(sequence, (value) => value + 1).pipe(
            Effect.map((value) => P.AttemptId.make(`admin-attempt-${value}`)),
          ),
        }),
      ),
    ),
  )
  const persistence = Persistence.layer.pipe(Layer.provide(database))
  const auth = Authentication.layer({
    ownerToken: Redacted.make(ownerToken),
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        CredentialCryptoLive,
        MachineCredentialsLive.pipe(Layer.provide(execution)),
        Layer.succeed(AccessTokens, {
          verify: () =>
            Effect.fail(new AuthenticationError({ reason: "unauthenticated" })),
        }),
      ),
    ),
  )
  const dependencies = Layer.mergeAll(
    database,
    execution,
    persistence,
    auth,
    CredentialCryptoLive,
    poolLayer(SELF, Redacted.make("entities-proof")),
    Layer.succeed(AdminRuntime, { now: Effect.succeed(now) }),
  )
  const services = serviceLayer.pipe(Layer.provideMerge(dependencies))
  const context = yield* Layer.build(services)
  return yield* Effect.gen(function* () {
    const crypto = yield* CredentialCrypto
    const issued = yield* crypto.issue
    const other = yield* crypto.issue
    const machines = yield* Machines
    const connections = yield* ConnectionStore
    yield* machines.register({
      machineId: machine,
      name: "Admin",
      capabilities: [],
      credentialHash: issued.hash,
    })
    yield* machines.register({
      machineId: otherMachine,
      name: "Other",
      capabilities: [],
      credentialHash: other.hash,
    })
    yield* machines.connect(machine, {
      machineId: machine,
      incarnationId: incarnation,
      protocolVersion: 1,
    })
    yield* machines.connect(otherMachine, {
      machineId: otherMachine,
      incarnationId: incarnation,
      protocolVersion: 1,
    })
    yield* connections.designate(
      { workspaceId, connectorId: machine },
      { connectionId: "primary" },
    )
    yield* connections.designate(
      { workspaceId, connectorId: otherMachine },
      { connectionId: "foreign" },
    )
    const handler = yield* makeAdminHandler({ allowedOrigins: [origin] })
    const post = (
      name: string,
      body: unknown,
      headers: Readonly<Record<string, string>> = {},
    ) =>
      handler(
        new Request(`https://cloud.example.com/api/admin/machine/${name}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${Redacted.value(issued.token)}`,
            "x-chad-machine-id": machine,
            "content-type": "application/json",
            ...headers,
          },
          body: JSON.stringify(body),
        }),
      )
    return { context, post, time, connections, token: issued.token }
  }).pipe(Effect.provideContext(context))
})

const decoded = Effect.fnUntraced(function* <A>(
  response: Response | undefined,
  schema: Schema.ConstraintDecoder<A>,
) {
  if (response === undefined) throw new Error("Admin route did not match")
  expect(
    response.status,
    yield* Effect.promise(() => response.clone().text()),
  ).toBe(200)
  const value: unknown = yield* Effect.promise(() => response.json())
  return yield* Schema.decodeUnknownEffect(schema)(value)
})
const failure = Effect.fnUntraced(function* (
  response: Response | undefined,
  status: number,
  reason: string,
) {
  if (response === undefined) throw new Error("Admin route did not match")
  expect(response.status).toBe(status)
  const value: unknown = yield* Effect.promise(() => response.json())
  const envelope = yield* Schema.decodeUnknownEffect(
    Schema.Struct({
      error: Schema.Struct({ reason: Schema.String }),
    }),
  )(value)
  expect(envelope.error.reason).toBe(reason)
})
type Provided =
  Effect.Success<typeof fixture>["context"] extends Context.Context<
    infer Services
  >
    ? Services
    : never
const run = <E>(
  program: (
    f: Effect.Success<typeof fixture>,
  ) => Effect.Effect<void, E, Provided | Scope.Scope>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* fixture
        yield* program(f).pipe(Effect.provideContext(f.context))
      }),
    ),
  )

const addTurn = Effect.fnUntraced(function* (
  time: Ref.Ref<number>,
  name: string,
  startedAt: number,
  endedAt: number,
  inputTokens: number,
  outputTokens: number,
  failure: string | null,
) {
  const sessions = yield* Sessions
  const execution = yield* Execution
  const sessionId = P.SessionId.make(`session-${name}`)
  const requestKey = P.RequestKey.make(`request-${name}`)
  yield* sessions.create({
    sessionId,
    threadId: P.ThreadId.make(`thread-${name}`),
    machineId: machine,
  })
  yield* sessions.admit({
    sessionId,
    requestKey,
    turnId: P.TurnId.make(`turn-${name}`),
    payload: {
      _tag: "Message",
      text: "Private prompt must not leak",
      source: "owner",
    },
  })
  yield* Ref.set(time, startedAt)
  const claimed = yield* execution.claim(machine, {
    requestKey,
    incarnationId: incarnation,
    operationId: P.OperationId.make(`claim-${name}`),
  })
  if (claimed._tag !== "Granted") throw new Error("Expected a grant")
  yield* Ref.set(time, endedAt)
  yield* execution.complete(machine, {
    execution: claimed.execution,
    operationId: P.OperationId.make(`complete-${name}`),
    outcome:
      failure === null
        ? { _tag: "Succeeded", result: null }
        : { _tag: "Failed", reason: failure },
    checkpoint: {
      firstSequence: 0,
      events: [{ _tag: "Usage", inputTokens, outputTokens, costUsd: null }],
    },
  })
})
const addTimer = Effect.fnUntraced(function* (
  owner: string,
  plugin: string,
  name: string,
  at: number,
) {
  const pool = yield* PoolClients
  const id = timerId(owner, plugin, name)
  yield* pool.timers(id).save(
    new Save({
      operationId: `save-${name}`,
      expectedRevision: 0,
      definition: {
        run: {
          key: `run-${name}`,
          machineId: owner,
          plugin,
          thread: "thread",
          prompt: "private timer prompt",
          label: name,
          mention: null,
        },
        at,
        recurrence: null,
      },
    }),
  )
  return id
})

it("reports real machine turns and authoritative timer totals in the requested IANA zone", async () => {
  await run((f) =>
    Effect.gen(function* () {
      yield* addTurn(
        f.time,
        "today",
        Date.UTC(2030, 3, 1, 23, 30),
        now - 1000,
        20,
        3,
        "RateLimit",
      )
      yield* addTurn(
        f.time,
        "week",
        now - 3 * 86_400_000,
        now - 3 * 86_400_000 + 1000,
        10,
        4,
        null,
      )
      yield* addTurn(
        f.time,
        "old",
        now - 10 * 86_400_000,
        now - 10 * 86_400_000 + 1000,
        1000,
        0,
        "OlderFailure",
      )
      const native = yield* Schema.decodeUnknownEffect(Source.Turn)({
        request_key: "historical-request",
        turn_id: "historical-turn",
        session_id: null,
        origin: "message",
        origin_plugin: null,
        origin_label: null,
        started_at: now - 2000,
        ended_at: now - 1500,
        outcome: "failed",
        failure: "RateLimit",
        failure_detail: "Private historical failure detail",
        status_message_id: null,
        starts: 1,
        graceful_cuts: 0,
        model: null,
        input_tokens: 5,
        output_tokens: 2,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        context_tokens: 0,
      })
      const receipt = (requestKey: string, target: string, space: string) =>
        env.DB.prepare(
          "INSERT INTO import_execution_receipts (workspace_id,kind,source_key,import_id,plan_digest,session_id,turn_id,value) VALUES (?,'turns',?,'fixture',?,NULL,?,?)",
        )
          .bind(
            space,
            requestKey,
            "a".repeat(64),
            native.turn_id,
            JSON.stringify({
              native: { ...native, request_key: requestKey },
              disposition: "historical",
              binding: {
                machineId: target,
                threadId: "historical-thread",
                target: {
                  connectionId: "primary",
                  actorId: "owner",
                  threadId: "historical-thread",
                  machineId: target,
                },
              },
            }),
          )
          .run()
      yield* Effect.promise(() =>
        receipt("historical-request", machine, workspaceId),
      )
      yield* Effect.promise(() =>
        receipt("request-today", machine, workspaceId),
      )
      yield* Effect.promise(() =>
        receipt("foreign-request", otherMachine, workspaceId),
      )
      yield* Effect.promise(() =>
        receipt("foreign-workspace", machine, "workspace-b"),
      )
      yield* addTimer(machine, "private", "due", now - 1)
      yield* addTimer(machine, "private", "future", now + 1000)
      yield* addTimer(otherMachine, "private", "foreign", now - 1)
      const status = yield* decoded(
        yield* f.post("status", { timezone: "America/New_York" }),
        M.Status,
      )
      expect(status).toEqual({
        recent: {
          failed: [{ reason: "RateLimit", count: 2 }],
          last: [
            { turn: "turn-today", reason: "RateLimit", at: now - 1000 },
            { turn: "historical-turn", reason: "RateLimit", at: now - 1500 },
            {
              turn: "turn-old",
              reason: "OlderFailure",
              at: now - 10 * 86_400_000 + 1000,
            },
          ],
          today: 30,
          week: 44,
        },
        timers: [{ plugin: "private", count: 2, overdue: 1 }],
      })
      const utc = yield* decoded(
        yield* f.post("status", { timezone: "UTC" }),
        M.Status,
      )
      expect(utc.recent.today).toBe(7)
      expect(JSON.stringify(status)).not.toContain("Private prompt")
      expect(JSON.stringify(status)).not.toContain("private timer prompt")
      expect(JSON.stringify(status)).not.toContain(
        "Private historical failure detail",
      )
      expect(
        (yield* f.post("status", { timezone: "not/a/timezone" }))?.status,
      ).toBe(400)
      expect(
        (yield* f.post("status", { timezone: "UTC", execute: true }))?.status,
      ).toBe(400)
      expect(
        (yield* f.post("status", {
          timezone: "UTC",
          workspaceId: "foreign-workspace",
        }))?.status,
      ).toBe(403)
      expect(
        (yield* f.post(
          "status",
          { timezone: "UTC" },
          { authorization: `Bearer ${ownerToken}` },
        ))?.status,
      ).toBe(401)
      expect(
        (yield* f.post(
          "status",
          { timezone: "UTC" },
          { origin: "https://evil.example.com" },
        ))?.status,
      ).toBe(403)
      yield* Effect.promise(() =>
        env.DB.prepare(
          "UPDATE import_execution_receipts SET turn_id='contradictory-turn' WHERE workspace_id=? AND source_key='historical-request'",
        )
          .bind(workspaceId)
          .run(),
      )
      yield* failure(
        yield* f.post("status", { timezone: "UTC" }),
        503,
        "unavailable",
      )
    }),
  )
})

it("retains a concurrent next-revision chunk upload while purging obsolete private generations", async () => {
  await run((f) =>
    Effect.gen(function* () {
      const plugins = yield* PluginStore
      const crypto = yield* CredentialCrypto
      const initial = {
        _tag: "Json",
        content: "old".repeat(20_000),
      } satisfies Payload
      const replacement = {
        _tag: "Json",
        content: "concurrent accepted value",
      } satisfies Payload
      const text = JSON.stringify(replacement)
      const bytes = new TextEncoder().encode(text)
      const sha256 = yield* crypto.hash(Redacted.make(text))
      const data = yield* Schema.encodeEffect(Schema.Uint8ArrayFromBase64)(
        bytes,
      )
      const keyAddress = { scope, plugin: "private", key: "concurrent" }
      const address = { ...keyAddress, generation: "concurrent-upload" }
      yield* plugins.compareAndSet({
        ...keyAddress,
        expectedRevision: 0,
        value: initial,
        provenance,
      })
      const concurrentStore = PluginStore.of({
        ...plugins,
        compareAndSet: Effect.fnUntraced(function* (input) {
          const result = yield* plugins.compareAndSet(input)
          if (input.value === null && input.key === address.key) {
            yield* plugins.begin({
              ...address,
              expectedRevision: result.revision,
              byteLength: bytes.length,
              chunkCount: 1,
              sha256,
              provenance,
            })
            yield* plugins.putChunk({ ...address, index: 0, data })
          }
          return result
        }),
      })
      const context = yield* Layer.buildWithMemoMap(
        serviceLayer,
        Layer.makeMemoMapUnsafe(),
        yield* Scope.Scope,
      ).pipe(Effect.provideService(PluginStore, concurrentStore))
      const handler = yield* makeAdminHandler({
        allowedOrigins: [origin],
      }).pipe(Effect.provideContext(context))
      const response = yield* handler(
        new Request("https://cloud.example.com/api/admin/machine/drop-plugin", {
          method: "POST",
          headers: {
            authorization: `Bearer ${Redacted.value(f.token)}`,
            "x-chad-machine-id": machine,
            "content-type": "application/json",
          },
          body: JSON.stringify({ plugin: "private" }),
        }),
      )
      expect(yield* decoded(response, M.Dropped)).toEqual({ keys: 1 })
      yield* plugins.commit(address)
      expect((yield* plugins.get(keyAddress))?.value).toEqual(replacement)
    }),
  )
})

it("drops only machine-private plugin values through CAS and cleans their obsolete chunks without workspace deletion", async () => {
  await run((f) =>
    Effect.gen(function* () {
      const plugins = yield* PluginStore
      const value = {
        _tag: "Json",
        content: "private".repeat(10_000),
      } satisfies Payload
      const first = yield* plugins.compareAndSet({
        scope,
        plugin: "private",
        key: "large",
        expectedRevision: 0,
        value,
        provenance,
      })
      const crypto = yield* CredentialCrypto
      const pendingText = JSON.stringify({
        _tag: "Json",
        content: "unfinished upload",
      })
      const pendingBytes = new TextEncoder().encode(pendingText)
      const pending = {
        scope,
        plugin: "private",
        key: "staged",
        generation: "staged-before-purge",
      }
      yield* plugins.begin({
        ...pending,
        expectedRevision: 0,
        byteLength: pendingBytes.length,
        chunkCount: 1,
        sha256: yield* crypto.hash(Redacted.make(pendingText)),
        provenance,
      })
      yield* plugins.putChunk({
        ...pending,
        index: 0,
        data: yield* Schema.encodeEffect(Schema.Uint8ArrayFromBase64)(
          pendingBytes,
        ),
      })
      yield* plugins.compareAndSet({
        scope: { _tag: "Workspace", workspaceId },
        plugin: "private",
        key: "shared",
        expectedRevision: 0,
        value,
        provenance,
      })
      yield* plugins.compareAndSet({
        scope: { ...scope, machineId: otherMachine },
        plugin: "private",
        key: "other",
        expectedRevision: 0,
        value,
        provenance,
      })
      yield* plugins.compareAndSet({
        scope,
        plugin: "cron",
        key: "native-timer-thread/protected",
        expectedRevision: 0,
        value,
        provenance,
      })
      expect(
        yield* decoded(
          yield* f.post("drop-plugin", { plugin: "private" }),
          M.Dropped,
        ),
      ).toEqual({ keys: 1 })
      const cleared = yield* plugins.getHead({
        scope,
        plugin: "private",
        key: "large",
      })
      expect(cleared?.revision).toBe(first.revision + 1)
      expect(cleared?.value).toBeNull()
      expect(
        (yield* Effect.flip(
          plugins.compareAndSet({
            scope,
            plugin: "private",
            key: "large",
            expectedRevision: first.revision,
            value,
            provenance,
          }),
        )).reason,
      ).toBe("conflict")
      const remaining = yield* Effect.promise(() =>
        env.DB.prepare(
          "SELECT COUNT(*) AS total FROM persistence_plugin_chunks WHERE workspace_id=? AND scope_kind='Machine' AND scope_owner=? AND plugin='private'",
        )
          .bind(workspaceId, machine)
          .first(),
      )
      expect(remaining?.total).toBe(0)
      expect(
        (yield* plugins.get({
          scope: { _tag: "Workspace", workspaceId },
          plugin: "private",
          key: "shared",
        }))?.value,
      ).toEqual(value)
      expect(
        (yield* plugins.get({
          scope: { ...scope, machineId: otherMachine },
          plugin: "private",
          key: "other",
        }))?.value,
      ).toEqual(value)
      yield* f.connections.designate(
        { workspaceId: "workspace-b", connectorId: machine },
        { connectionId: "second" },
      )
      expect(
        (yield* f.post("drop-plugin", { plugin: "private" }))?.status,
      ).toBe(409)
      expect(
        yield* decoded(
          yield* f.post("drop-plugin", { workspaceId, plugin: "private" }),
          M.Dropped,
        ),
      ).toEqual({ keys: 0 })
      yield* failure(
        yield* f.post("drop-plugin", { workspaceId, plugin: "cron" }),
        409,
        "operator_required",
      )
      expect(
        (yield* plugins.get({
          scope,
          plugin: "cron",
          key: "native-timer-thread/protected",
        }))?.value,
      ).toEqual(value)
    }),
  )
})

it("purges only machine-assigned physical timers and forgets only its designated connector resume state", async () => {
  await run((f) =>
    Effect.gen(function* () {
      const pool = yield* PoolClients
      const own = yield* addTimer(machine, "private", "own", now + 1000)
      const foreign = yield* addTimer(
        otherMachine,
        "private",
        "foreign",
        now + 1000,
      )
      const cron = yield* addTimer(
        machine,
        "cron",
        "global-job#revision",
        now + 1000,
      )
      const cronBefore = yield* pool.timers(cron).inspect()
      yield* failure(
        yield* f.post("purge-timers", { plugin: "cron" }),
        409,
        "operator_required",
      )
      expect((yield* pool.timers(cron).inspect()).desired).not.toBeNull()
      expect((yield* pool.timers(cron).inspect()).revision).toBe(
        cronBefore.revision,
      )
      expect(
        yield* decoded(
          yield* f.post("purge-timers", { plugin: "private" }),
          M.Purged,
        ),
      ).toEqual({ count: 1 })
      expect((yield* pool.timers(own).inspect()).desired).toBeNull()
      expect((yield* pool.timers(foreign).inspect()).desired).not.toBeNull()
      const owner = { workspaceId, connectorId: machine }
      const resume = {
        _tag: "Json",
        content: { session: "private-resume" },
      } satisfies Payload
      yield* f.connections.update(owner, {
        connectionId: "primary",
        shardId: "key-value-store",
        expectedRevision: 0,
        resume,
      })
      yield* f.connections.update(owner, {
        connectionId: "primary",
        shardId: "timer-target/protected",
        expectedRevision: 0,
        resume,
      })
      yield* f.connections.update(
        { workspaceId, connectorId: otherMachine },
        {
          connectionId: "foreign",
          shardId: "key-value-store",
          expectedRevision: 0,
          resume,
        },
      )
      expect(
        (yield* f.post("forget-connection", { connection: "foreign" }))?.status,
      ).toBe(403)
      expect(
        yield* decoded(
          yield* f.post("forget-connection", { connection: "primary" }),
          Schema.Null,
        ),
      ).toBeNull()
      expect(
        (yield* f.connections.get(owner, {
          connectionId: "primary",
          shardId: "key-value-store",
        }))?.resume,
      ).toBeNull()
      expect(
        (yield* f.connections.get(owner, {
          connectionId: "primary",
          shardId: "timer-target/protected",
        }))?.resume,
      ).toEqual(resume)
      expect(
        (yield* f.connections.get(
          { workspaceId, connectorId: otherMachine },
          { connectionId: "foreign", shardId: "key-value-store" },
        ))?.resume,
      ).toEqual(resume)
      yield* f.connections.authorize(owner, "primary")
    }),
  )
})

it("selects an executor's workspace independently of the connector without widening machine operations or forgetting authority", async () => {
  await run((f) =>
    Effect.gen(function* () {
      const db = drizzle(env.DB)
      yield* Effect.promise(() =>
        db
          .update(connectionOwners)
          .set({ connectorId: otherMachine, ownershipGeneration: 2 })
          .where(eq(connectionOwners.connectionId, "primary")),
      )
      yield* Effect.promise(() =>
        db.insert(connectionPolicies).values({
          workspaceId,
          connectionId: "primary",
          targetMachineId: machine,
          actorIds: '["owner"]',
          producerMachineIds: "[]",
          revision: 1,
        }),
      )
      const plugins = yield* PluginStore
      const address = { scope, plugin: "private", key: "executor-key" }
      const foreign = {
        ...address,
        scope: { ...scope, machineId: otherMachine },
      }
      for (const entry of [address, foreign])
        yield* plugins.compareAndSet({
          ...entry,
          expectedRevision: 0,
          value: { _tag: "Json", content: "retained" },
          provenance,
        })
      expect(
        yield* decoded(yield* f.post("status", { timezone: "UTC" }), M.Status),
      ).toEqual({
        recent: { failed: [], last: [], today: 0, week: 0 },
        timers: [],
      })
      yield* failure(
        yield* f.post("status", { workspaceId: "unrelated", timezone: "UTC" }),
        403,
        "forbidden",
      )
      expect(
        yield* decoded(
          yield* f.post("drop-plugin", { plugin: "private" }),
          M.Dropped,
        ),
      ).toEqual({ keys: 1 })
      expect((yield* plugins.get(address))?.value).toBeNull()
      expect((yield* plugins.get(foreign))?.value).toEqual({
        _tag: "Json",
        content: "retained",
      })
      yield* failure(
        yield* f.post("forget-connection", { connection: "primary" }),
        403,
        "forbidden",
      )
      // Production approval alone also establishes workspace selection, but the
      // connection remains the other connector's responsibility.
      yield* Effect.promise(() =>
        db
          .update(connectionPolicies)
          .set({
            targetMachineId: otherMachine,
            producerMachineIds: JSON.stringify([machine]),
            revision: 2,
          })
          .where(eq(connectionPolicies.connectionId, "primary")),
      )
      yield* decoded(yield* f.post("status", { timezone: "UTC" }), M.Status)
      yield* failure(
        yield* f.post("forget-connection", { connection: "primary" }),
        403,
        "forbidden",
      )
      yield* Effect.promise(() =>
        db
          .update(connectionPolicies)
          .set({ producerMachineIds: "[]", revision: 3 })
          .where(eq(connectionPolicies.connectionId, "primary")),
      )
      yield* failure(
        yield* f.post("status", { timezone: "UTC" }),
        403,
        "forbidden",
      )
      yield* Effect.promise(() =>
        db
          .update(connectionPolicies)
          .set({ targetMachineId: machine, revision: 4 })
          .where(eq(connectionPolicies.connectionId, "primary")),
      )
      yield* (yield* Machines).revoke(machine)
      yield* failure(
        yield* f.post("status", { timezone: "UTC" }),
        401,
        "unauthenticated",
      )
    }),
  )
})
