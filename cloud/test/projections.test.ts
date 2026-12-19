import { env } from "cloudflare:workers"
import { eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Effect, Layer, Redacted, Ref, Schema } from "effect"
import { expect, it } from "vitest"
import {
  AccessTokens,
  Authentication,
  AuthenticationError,
  CredentialCrypto,
} from "../src/auth/Authentication.ts"
import { CredentialCryptoLive } from "../src/auth/Crypto.ts"
import { MachineCredentialsLive } from "../src/auth/Machines.ts"
import { layerD1 } from "../src/execution/D1.ts"
import * as P from "../src/execution/Protocol.ts"
import {
  Execution,
  ExecutionRuntime,
  Machines,
  Sessions,
} from "../src/execution/Services.ts"
import { attempts, requests } from "../src/execution/schema.ts"
import { layer as activity } from "../src/projections/Activity.ts"
import * as M from "../src/projections/ActivityModel.ts"
import { makeProjectionHandler } from "../src/projections/Http.ts"
import { D1Binding } from "../src/storage/D1.ts"
import { sourceReceipts, turnDetails } from "../src/import/execution-schema.ts"
import * as Source from "../src/import/Source.ts"

const ownerToken = "projection-owner-fixture-token-".repeat(2)
const machineToken = Redacted.make(
  "projection-machine-fixture-token-".repeat(2),
)
const machineId = P.MachineId.make("projection-machine")
const incarnationId = P.IncarnationId.make("projection-process")

const run = <A, E>(
  program: Effect.Effect<
    A,
    E,
    | Machines
    | Sessions
    | Execution
    | Authentication
    | CredentialCrypto
    | D1Binding
    | import("../src/projections/Activity.ts").Activity
  >,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sequence = yield* Ref.make(0)
      const database = Layer.succeed(D1Binding, env.DB)
      const execution = layerD1.pipe(
        Layer.provide(
          Layer.merge(
            database,
            Layer.succeed(ExecutionRuntime, {
              now: Effect.succeed(1000),
              nextAttemptId: Ref.updateAndGet(sequence, (n) => n + 1).pipe(
                Effect.map((n) => P.AttemptId.make(`projection-attempt-${n}`)),
              ),
            }),
          ),
        ),
      )
      const auth = Authentication.layer({
        ownerToken: Redacted.make(ownerToken),
        accessOwnerSubject: "projection-owner",
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            CredentialCryptoLive,
            MachineCredentialsLive.pipe(Layer.provide(execution)),
            Layer.succeed(AccessTokens, {
              verify: (token) =>
                Redacted.value(token) === "projection-dashboard"
                  ? Effect.succeed({ subject: "projection-owner" })
                  : Effect.fail(
                      new AuthenticationError({ reason: "unauthenticated" }),
                    ),
            }),
          ),
        ),
      )
      return yield* program.pipe(
        Effect.provide(
          Layer.mergeAll(
            database,
            execution,
            auth,
            CredentialCryptoLive,
            activity.pipe(Layer.provide(database)),
          ),
        ),
      )
    }),
  )

const fixture = Effect.gen(function* () {
  const machines = yield* Machines
  const sessions = yield* Sessions
  const execution = yield* Execution
  const crypto = yield* CredentialCrypto
  yield* machines.register({
    machineId,
    name: "Projection fixture",
    capabilities: ["fixture"],
    credentialHash: yield* crypto.hash(machineToken),
  })
  yield* machines.connect(machineId, {
    machineId,
    incarnationId,
    protocolVersion: 1,
  })
  yield* machines.reportCapabilities(machineId, {
    machineId,
    incarnationId,
    capabilities: ["fixture"],
  })
  const start = Effect.fnUntraced(function* (
    key: string,
    payload: typeof P.RequestPayload.Type = {
      _tag: "Message",
      text: "private prompt",
      source: "fixture",
    },
  ) {
    const sessionId = P.SessionId.make(`session-${key}`)
    yield* sessions.create({
      sessionId,
      threadId: P.ThreadId.make(`thread-${key}`),
      machineId,
    })
    yield* sessions.admit({
      sessionId,
      requestKey: P.RequestKey.make(key),
      turnId: P.TurnId.make(`turn-${key}`),
      payload,
    })
    const claimed = yield* execution.claim(machineId, {
      requestKey: P.RequestKey.make(key),
      incarnationId,
      operationId: P.OperationId.make(`claim-${key}`),
    })
    if (claimed._tag !== "Granted")
      return yield* Effect.fail("Expected granted execution")
    return claimed.execution
  })
  const finish = (
    reference: P.ExecutionRef,
    outcome: P.TurnOutcome,
    firstSequence = 0,
  ) =>
    execution.complete(machineId, {
      execution: reference,
      operationId: P.OperationId.make(`complete-${reference.requestKey}`),
      outcome,
      checkpoint: {
        firstSequence,
        events: [
          {
            _tag: "History",
            message: {
              _tag: "HistoryAppended",
              messages: [{ role: "assistant", content: "private history" }],
              environment: null,
            },
          },
        ],
      },
    })
  const handler = yield* makeProjectionHandler
  const get = (query = "", token: string | undefined = ownerToken) =>
    handler(
      new Request(`https://chad.example/api/activity${query}`, {
        headers:
          token === undefined ? {} : { authorization: `Bearer ${token}` },
      }),
    )
  const page = Effect.fnUntraced(function* (query = "") {
    const response = yield* get(query)
    expect(response?.status).toBe(200)
    if (response === undefined) return yield* Effect.fail("Missing response")
    return yield* Schema.decodeUnknownEffect(M.Page)(
      yield* Effect.promise(() => response.json()),
    )
  })
  return { machines, sessions, execution, start, finish, get, page, handler }
})

it("projects real turns with stable timestamp/sequence cursors without exposing execution content", () =>
  run(
    Effect.gen(function* () {
      const f = yield* fixture
      const answered = yield* f.start("answered")
      yield* f.execution.checkpoint(machineId, {
        execution: answered,
        operationId: P.OperationId.make("answered-model"),
        firstSequence: 0,
        events: [
          {
            _tag: "Context",
            update: { _tag: "TurnMetadata", model: "openai-compat/fixture" },
          },
        ],
      })
      yield* f.finish(
        answered,
        {
          _tag: "Succeeded",
          result: { secret: "private result" },
        },
        1,
      )
      const failed = yield* f.start("failed", {
        _tag: "Plugin",
        plugin: "fixture",
        input: { secret: "private plugin input" },
      })
      yield* f.finish(failed, { _tag: "Failed", reason: "private failure" })
      const stopped = yield* f.start("stopped")
      yield* f.sessions.control({
        sessionId: stopped.sessionId,
        operationId: P.OperationId.make("stop-command"),
        control: { _tag: "Stop", reason: "private control" },
      })
      yield* f.finish(stopped, { _tag: "Stopped", reason: "private stop" })
      const active = yield* f.start("active")
      yield* f.execution.interrupt(machineId, {
        execution: active,
        operationId: P.OperationId.make("interrupt-active"),
        reason: "contact lost",
      })
      yield* f.sessions.create({
        sessionId: P.SessionId.make("pending-session"),
        threadId: P.ThreadId.make("pending-thread"),
        machineId,
      })
      yield* f.sessions.admit({
        sessionId: P.SessionId.make("pending-session"),
        requestKey: P.RequestKey.make("pending"),
        turnId: P.TurnId.make("turn-pending"),
        payload: { _tag: "Message", text: "pending", source: "fixture" },
      })
      const db = drizzle(env.DB)
      yield* Effect.promise(() =>
        db
          .update(attempts)
          .set({ createdAt: 2000 })
          .where(eq(attempts.attemptId, active.attemptId)),
      )
      const first = yield* f.page("?limit=2")
      expect(first.turns).toEqual([
        {
          id: "turn-active",
          sessionId: "session-active",
          origin: "message",
          model: null,
          outcome: null,
          startedAt: 2000,
          endedAt: null,
        },
        {
          id: "turn-stopped",
          sessionId: "session-stopped",
          origin: "message",
          model: null,
          outcome: "stopped",
          startedAt: 1000,
          endedAt: 1000,
        },
      ])
      expect(first.next).toMatchObject({ startedAt: 1000 })
      if (first.next === null) return yield* Effect.fail("Missing cursor")
      const newlyStarted = yield* f.start("newly-started")
      yield* Effect.promise(() =>
        db
          .update(attempts)
          .set({ createdAt: 3000 })
          .where(eq(attempts.attemptId, newlyStarted.attemptId)),
      )
      const next = yield* f.page(
        `?limit=2&before=${encodeURIComponent(JSON.stringify(first.next))}`,
      )
      expect(
        next.turns.map((turn) => [turn.id, turn.origin, turn.outcome]),
      ).toEqual([
        ["turn-failed", "plugin", "failed"],
        ["turn-answered", "message", "answered"],
      ])
      expect(next.next).toBeNull()
      expect(
        next.turns.find((turn) => turn.id === "turn-answered"),
      ).toMatchObject({
        model: "openai-compat/fixture",
        endedAt: 1000,
      })
      expect((yield* f.page()).turns).toHaveLength(5)
      expect(JSON.stringify([first, next])).not.toContain("private")
      expect(
        (yield* f.execution.snapshot(machineId, answered)).history,
      ).toEqual([{ role: "assistant", content: "private history" }])
    }),
  ))

it("retains a single logical turn and its original cursor identity across reconciliation", () =>
  run(
    Effect.gen(function* () {
      const f = yield* fixture
      const earlier = yield* f.start("earlier")
      yield* f.finish(earlier, { _tag: "Succeeded", result: null })
      const original = yield* f.start("reconciled")
      const before = yield* f.page("?limit=1")
      yield* f.execution.interrupt(machineId, {
        execution: original,
        operationId: P.OperationId.make("interrupt"),
        reason: "executor stopped",
      })
      const successor = P.IncarnationId.make("projection-successor")
      yield* f.machines.connect(machineId, {
        machineId,
        incarnationId: successor,
        protocolVersion: 1,
      })
      const reconciled = yield* f.execution.reconcile(machineId, {
        execution: original,
        incarnationId: successor,
        operationId: P.OperationId.make("reconcile"),
        authorization: {
          _tag: "PredecessorStopped",
          evidence: "fixture process exited",
        },
        note: "resume",
      })
      if (reconciled._tag !== "Resumed")
        return yield* Effect.fail("Expected resumed execution")
      yield* f.execution.complete(machineId, {
        execution: reconciled.execution,
        operationId: P.OperationId.make("complete-resumed"),
        outcome: { _tag: "Succeeded", result: null },
        checkpoint: {
          firstSequence: reconciled.committedThrough + 1,
          events: [],
        },
      })
      const after = yield* f.page("?limit=1")
      expect(after.next).toEqual(before.next)
      expect(after.turns).toEqual([
        {
          id: "turn-reconciled",
          sessionId: "session-reconciled",
          origin: "message",
          model: null,
          outcome: "answered",
          startedAt: 1000,
          endedAt: 1000,
        },
      ])
      expect((yield* f.page()).turns).toHaveLength(2)
    }),
  ))

it("authenticates dashboard and owner reads and rejects malformed or unbounded queries", () =>
  run(
    Effect.gen(function* () {
      const f = yield* fixture
      const unauthenticated = yield* f.handler(
        new Request("https://chad.example/api/activity"),
      )
      expect(unauthenticated?.status).toBe(401)
      expect((yield* f.get("", Redacted.value(machineToken)))?.status).toBe(401)
      expect(
        (yield* f.handler(
          new Request("https://chad.example/api/activity", {
            headers: { "cf-access-jwt-assertion": "projection-dashboard" },
          }),
        ))?.status,
      ).toBe(200)
      for (const query of [
        "?limit=0",
        "?limit=101",
        "?limit=1&limit=2",
        "?extra=true",
        "?before=%7B%7D",
        `?before=${encodeURIComponent(JSON.stringify({ startedAt: 1, sequence: 0 }))}`,
        `?before=${"x".repeat(8192)}`,
      ]) {
        expect((yield* f.get(query))?.status).toBe(400)
      }
      expect(
        (yield* f.handler(
          new Request("https://chad.example/api/activity", {
            method: "POST",
            headers: { authorization: `Bearer ${ownerToken}` },
          }),
        ))?.status,
      ).toBe(405)
      expect(
        yield* f.handler(new Request("https://chad.example/api/host")),
      ).toBeUndefined()
      const response = yield* f.get()
      expect(response?.headers.get("cache-control")).toBe("private, no-store")
      expect(response?.headers.get("referrer-policy")).toBe("no-referrer")
    }),
  ))

it("authenticates native activity reads and scopes every logical-turn page to the registered machine", () =>
  run(
    Effect.gen(function* () {
      const f = yield* fixture
      const earlier = yield* f.start("machine-earlier")
      yield* f.finish(earlier, { _tag: "Succeeded", result: null })
      yield* Effect.promise(() =>
        drizzle(env.DB)
          .update(turnDetails)
          .set({
            model: "imported-original-model",
            startedAt: 500,
            endedAt: 750,
            origin: null,
            native: JSON.stringify({ prompt: "private-imported-native-state" }),
          })
          .where(eq(turnDetails.requestKey, earlier.requestKey)),
      )
      const latest = yield* f.start("machine-latest")
      yield* f.finish(latest, { _tag: "Stopped", reason: "fixture" })
      const otherId = P.MachineId.make("projection-other-machine")
      const otherIncarnation = P.IncarnationId.make("projection-other-process")
      const otherToken = Redacted.make("projection-other-credential-".repeat(2))
      yield* f.machines.register({
        machineId: otherId,
        name: "Other projection fixture",
        capabilities: ["fixture", "private-plugin"],
        credentialHash: yield* (yield* CredentialCrypto).hash(otherToken),
      })
      yield* f.machines.connect(otherId, {
        machineId: otherId,
        incarnationId: otherIncarnation,
        protocolVersion: 1,
      })
      yield* f.machines.reportCapabilities(otherId, {
        machineId: otherId,
        incarnationId: otherIncarnation,
        capabilities: ["fixture", "private-plugin"],
      })
      const otherSession = P.SessionId.make("other-private-session")
      const otherKey = P.RequestKey.make("other-private-request")
      yield* f.sessions.create({
        sessionId: otherSession,
        threadId: P.ThreadId.make("other-private-thread"),
        machineId: otherId,
      })
      yield* f.sessions.admit({
        sessionId: otherSession,
        requestKey: otherKey,
        turnId: P.TurnId.make("other-private-turn"),
        payload: {
          _tag: "Plugin",
          plugin: "private-plugin",
          input: { secret: "other-machine-content" },
        },
      })
      const claimed = yield* f.execution.claim(otherId, {
        requestKey: otherKey,
        incarnationId: otherIncarnation,
        operationId: P.OperationId.make("other-private-claim"),
      })
      if (claimed._tag !== "Granted")
        return yield* Effect.fail("Expected other execution")
      yield* f.execution.complete(otherId, {
        execution: claimed.execution,
        operationId: P.OperationId.make("other-private-complete"),
        outcome: { _tag: "Failed", reason: "other-machine-content" },
        checkpoint: { firstSequence: 0, events: [] },
      })
      expect((yield* f.page()).turns).toHaveLength(3)
      const get = (
        query = "",
        id: string = machineId,
        token: string = Redacted.value(machineToken),
      ) =>
        f.handler(
          new Request(`https://chad.example/api/activity/machine${query}`, {
            headers: {
              authorization: `Bearer ${token}`,
              "x-chad-machine-id": id,
            },
          }),
        )
      const first = yield* get("?limit=1")
      expect(first?.status).toBe(200)
      if (first === undefined) return yield* Effect.fail("Missing machine page")
      const firstPage = yield* Schema.decodeUnknownEffect(M.Page)(
        yield* Effect.promise(() => first.json()),
      )
      expect(firstPage.turns.map((turn) => turn.id)).toEqual([
        "turn-machine-latest",
      ])
      if (firstPage.next === null)
        return yield* Effect.fail("Missing machine cursor")
      const next = yield* get(
        `?limit=1&before=${encodeURIComponent(JSON.stringify(firstPage.next))}`,
      )
      expect(next?.status).toBe(200)
      if (next === undefined)
        return yield* Effect.fail("Missing next machine page")
      const nextPage = yield* Schema.decodeUnknownEffect(M.Page)(
        yield* Effect.promise(() => next.json()),
      )
      expect(nextPage.turns.map((turn) => turn.id)).toEqual([
        "turn-machine-earlier",
      ])
      expect(nextPage.turns[0]).toMatchObject({
        model: "imported-original-model",
        startedAt: 500,
        endedAt: 750,
        origin: null,
      })
      expect(nextPage.next).toBeNull()
      expect(JSON.stringify([firstPage, nextPage])).not.toContain("other-")
      expect(JSON.stringify([firstPage, nextPage])).not.toContain(
        "private-imported-native-state",
      )
      expect((yield* get("?machineId=projection-other-machine"))?.status).toBe(
        400,
      )
      expect((yield* get("", otherId))?.status).toBe(401)
      expect((yield* get("", machineId, ownerToken))?.status).toBe(401)
      expect((yield* f.get("", Redacted.value(machineToken)))?.status).toBe(401)

      yield* Effect.promise(() =>
        drizzle(env.DB)
          .update(requests)
          .set({ payload: '{"_tag":"other-private-corruption"}' })
          .where(eq(requests.requestKey, otherKey)),
      )
      const isolated = yield* get()
      expect(isolated?.status).toBe(200)
      if (isolated === undefined)
        return yield* Effect.fail("Missing isolated page")
      expect(
        JSON.stringify(yield* Effect.promise(() => isolated.json())),
      ).not.toContain("other-")
      const corruptOwnPage = yield* get("", otherId, Redacted.value(otherToken))
      expect(corruptOwnPage?.status).toBe(503)
      if (corruptOwnPage === undefined)
        return yield* Effect.fail("Missing corrupt own page")
      expect(yield* Effect.promise(() => corruptOwnPage.json())).toEqual({
        error: { reason: "invalid_metadata" },
      })
      yield* f.machines.revoke(machineId)
      expect((yield* get())?.status).toBe(401)
    }),
  ))

it("fails closed on corrupt persisted metadata without leaking raw values", () =>
  run(
    Effect.gen(function* () {
      const f = yield* fixture
      yield* f.start("corrupt")
      yield* Effect.promise(() =>
        drizzle(env.DB)
          .update(requests)
          .set({ payload: '{"_tag":"private corrupt metadata"}' })
          .where(eq(requests.requestKey, "corrupt")),
      )
      const response = yield* f.get()
      expect(response?.status).toBe(503)
      if (response === undefined) return yield* Effect.fail("Missing response")
      expect(yield* Effect.promise(() => response.json())).toEqual({
        error: { reason: "unavailable" },
      })
    }),
  ))

it("pages exact historical receipts alongside live turns without inventing IDs or crossing machine bindings", () =>
  run(
    Effect.gen(function* () {
      const f = yield* fixture
      const live = yield* f.start("historical-live")
      yield* f.finish(live, { _tag: "Succeeded", result: null })
      const noStart = yield* f.start("historical-no-start")
      yield* f.finish(noStart, { _tag: "Succeeded", result: null })
      const db = drizzle(env.DB)
      yield* Effect.promise(() =>
        db
          .update(turnDetails)
          .set({
            startedAt: null,
          })
          .where(eq(turnDetails.requestKey, noStart.requestKey)),
      )
      const binding = (id: string) => ({
        machineId: id,
        threadId: "canonical-historical-thread",
        target: {
          connectionId: "historical-connection",
          threadId: "native-historical-thread",
          actorId: "historical-actor",
          machineId: id,
        },
      })
      const native = (
        requestKey: string,
        sessionId: string | null = null,
        startedAt: number | null = 1000,
      ): typeof Source.Turn.Type => ({
        request_key: requestKey,
        turn_id: null,
        session_id: sessionId,
        origin: null,
        origin_plugin: null,
        origin_label: null,
        started_at: startedAt,
        ended_at: 1750,
        outcome: "stopped",
        failure: null,
        failure_detail: null,
        status_message_id: null,
        starts: 1,
        graceful_cuts: 0,
        model: `legacy-model-${requestKey}`,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        context_tokens: 0,
      })
      const entries = [
        { native: native("bound-no-session"), binding: binding(machineId) },
        {
          native: native("bound-no-turn", live.sessionId),
          binding: binding(machineId),
        },
        { native: native("unbound"), binding: null },
        { native: native("foreign"), binding: binding("foreign-machine") },
        {
          native: native("receipt-no-start", null, null),
          binding: binding(machineId),
        },
        {
          native: native(live.requestKey, live.sessionId),
          binding: binding(machineId),
        },
      ]
      yield* Effect.promise(() =>
        db.insert(sourceReceipts).values(
          entries.map((entry) => ({
            workspaceId: "historical-workspace",
            kind: "turns",
            sourceKey: entry.native.request_key,
            importId: "historical-import",
            planDigest: "historical-digest",
            sessionId: entry.native.session_id,
            turnId: entry.native.turn_id,
            value: JSON.stringify({ ...entry, disposition: "historical" }),
          })),
        ),
      )
      const owner = yield* f.page()
      expect(owner.turns).toHaveLength(5)
      expect(
        owner.turns.filter((turn) => turn.id === live.turnId),
      ).toHaveLength(1)
      for (const entry of entries.slice(0, 4)) {
        expect(owner.turns).toContainEqual({
          id: entry.native.turn_id,
          sessionId: entry.native.session_id,
          origin: entry.native.origin,
          model: entry.native.model,
          outcome: entry.native.outcome,
          startedAt: entry.native.started_at,
          endedAt: entry.native.ended_at,
        })
      }
      const machinePage = Effect.fnUntraced(function* (before?: M.Cursor) {
        const query =
          before === undefined
            ? ""
            : `&before=${encodeURIComponent(JSON.stringify(before))}`
        const response = yield* f.handler(
          new Request(
            `https://chad.example/api/activity/machine?limit=1${query}`,
            {
              headers: {
                authorization: `Bearer ${Redacted.value(machineToken)}`,
                "x-chad-machine-id": machineId,
              },
            },
          ),
        )
        expect(response?.status).toBe(200)
        if (response === undefined)
          return yield* Effect.fail("Missing machine response")
        return yield* Schema.decodeUnknownEffect(M.Page)(
          yield* Effect.promise(() => response.json()),
        )
      })
      const turns: Array<M.Turn> = []
      const cursors: Array<M.Cursor> = []
      let page = yield* machinePage()
      for (let count = 0; count < 4; count++) {
        turns.push(...page.turns)
        if (page.next === null) break
        cursors.push(page.next)
        page = yield* machinePage(page.next)
      }
      expect(turns).toHaveLength(3)
      expect(turns).toEqual(
        owner.turns.filter(
          (turn) =>
            turn.model !== "legacy-model-unbound" &&
            turn.model !== "legacy-model-foreign",
        ),
      )
      expect(new Set(cursors.map((cursor) => cursor.sequence)).size).toBe(2)
      expect(
        cursors.every(
          (cursor) => cursor.startedAt === 1000 && cursor.sequence > 0,
        ),
      ).toBe(true)
      expect(page.next).toBeNull()
      yield* Effect.promise(() =>
        db
          .update(sourceReceipts)
          .set({
            value: JSON.stringify({
              native: "foreign corrupt metadata",
              binding: binding("foreign-machine"),
              disposition: "historical",
            }),
          })
          .where(eq(sourceReceipts.sourceKey, "foreign")),
      )
      expect((yield* machinePage()).turns).toEqual(turns.slice(0, 1))
    }),
  ))

it("uses one bounded D1 statement per API page and indexed logical-turn lookups", () =>
  run(
    Effect.gen(function* () {
      const f = yield* fixture
      const queries: string[] = []
      const recording: D1Database = {
        prepare(query) {
          queries.push(query)
          return env.DB.prepare(query)
        },
        batch: (statements) => env.DB.batch(statements),
        exec: (query) => env.DB.exec(query),
        withSession: (bookmark) => env.DB.withSession(bookmark),
        dump: () => env.DB.dump(),
      }
      const handler = yield* makeProjectionHandler.pipe(
        Effect.provide(Layer.fresh(activity)),
        Effect.provideService(D1Binding, recording),
      )
      const request = (limit: number) =>
        new Request(`https://chad.example/api/activity?limit=${limit}`, {
          headers: { authorization: `Bearer ${ownerToken}` },
        })
      const empty = yield* handler(request(1))
      expect(empty?.status).toBe(200)
      expect(queries).toHaveLength(1)
      for (const key of ["budget-a", "budget-b", "budget-c"]) {
        const started = yield* f.start(key)
        yield* f.finish(started, { _tag: "Succeeded", result: null })
      }
      for (const limit of [1, 100]) {
        const response = yield* handler(request(limit))
        expect(response?.status).toBe(200)
        if (response === undefined)
          return yield* Effect.fail("Missing response")
        const page = yield* Schema.decodeUnknownEffect(M.Page)(
          yield* Effect.promise(() => response.json()),
        )
        expect(page.turns).toHaveLength(Math.min(limit, 3))
      }
      expect(queries).toHaveLength(3)
      const statement = queries[0]
      if (statement === undefined)
        return yield* Effect.fail("Missing activity query")
      const plan = yield* Effect.promise(() =>
        env.DB.prepare(`EXPLAIN QUERY PLAN ${statement}`)
          .bind(2)
          .all<{ detail: string }>(),
      )
      expect(
        plan.results.some((row) =>
          row.detail.includes("execution_attempt_request"),
        ),
      ).toBe(true)
    }),
  ))
