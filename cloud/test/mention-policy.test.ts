import { env } from "cloudflare:workers"
import { SELF } from "cloudflare:test"
import { and, eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Effect, Layer, Redacted, Ref } from "effect"
import { expect, it } from "vitest"
import * as Messages from "../../src/MentionMessages.ts"
import {
  AccessTokens,
  Authentication,
  AuthenticationError,
  CredentialCrypto,
} from "../src/auth/Authentication.ts"
import {
  ClientAuthentication,
  ClientCredentialStore,
  ClientId,
} from "../src/auth/ClientCredentials.ts"
import {
  ClientCredentialStoreLive,
  ClientCredentialsLive,
} from "../src/auth/ClientCredentialsD1.ts"
import { CredentialCryptoLive } from "../src/auth/Crypto.ts"
import { MachineCredentialsLive } from "../src/auth/Machines.ts"
import { Admission } from "../src/connections/Admission.ts"
import * as AdmissionD1 from "../src/connections/AdmissionD1.ts"
import * as Commands from "../src/connections/Commands.ts"
import * as MentionPolicy from "../src/connections/MentionPolicy.ts"
import { makeMentionPolicyHandler } from "../src/connections/MentionPolicyHttp.ts"
import * as PluginTurns from "../src/connections/PluginTurns.ts"
import { connectionPolicies } from "../src/connections/schema.ts"
import { layerD1 } from "../src/execution/D1.ts"
import { D1ExecutionStore } from "../src/execution/D1Store.ts"
import * as P from "../src/execution/Protocol.ts"
import {
  Execution,
  ExecutionRuntime,
  Machines,
  Sessions,
} from "../src/execution/Services.ts"
import * as T from "../src/execution/Tables.ts"
import * as ConnectionStore from "../src/persistence/ConnectionStore.ts"
import {
  connectionOwners,
  connectionRecords,
} from "../src/persistence/schema.ts"
import { D1Binding } from "../src/storage/D1.ts"
import worker from "../src/worker.ts"

const base = Layer.mergeAll(
  layerD1,
  D1ExecutionStore.layer,
  ConnectionStore.layer,
  AdmissionD1.layer,
  CredentialCryptoLive,
)
const authentication = Authentication.layer({
  ownerToken: Redacted.make("fixture-owner-".repeat(8)),
}).pipe(
  Layer.provide(
    Layer.mergeAll(
      MachineCredentialsLive.pipe(Layer.provide(base)),
      CredentialCryptoLive,
      Layer.succeed(AccessTokens, {
        verify: () =>
          Effect.fail(new AuthenticationError({ reason: "unauthenticated" })),
      }),
    ),
  ),
)
const authority = PluginTurns.layer.pipe(
  Layer.provideMerge(Layer.merge(base, authentication)),
)
const commands = Commands.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      authority,
      Commands.secretContinuationD1Layer.pipe(Layer.provide(authority)),
    ),
  ),
)
const clients = Layer.mergeAll(
  ClientCredentialStoreLive,
  ClientAuthentication.layer.pipe(
    Layer.provide(Layer.merge(CredentialCryptoLive, ClientCredentialsLive)),
  ),
).pipe(Layer.provide(CredentialCryptoLive))
const live = MentionPolicy.layer.pipe(
  Layer.provideMerge(Layer.merge(commands, clients)),
)

it("owns mention allowance in D1, replays logical results, and fences policy and result against authorization races", async () => {
  let beforeWrite: (() => Promise<void>) | undefined
  let beforeRead: (() => Promise<void>) | undefined
  const interruptWrite = async () => {
    const action = beforeWrite
    beforeWrite = undefined
    await action?.()
  }
  const statements = new WeakMap<D1PreparedStatement, D1PreparedStatement>()
  const plans = new Map<string, ReadonlyArray<unknown>>()
  const binding: D1Database = {
    prepare: (text) =>
      new Proxy(env.DB.prepare(text), {
        get: (statement, key) => {
          if (key !== "bind") {
            const value = Reflect.get(statement, key, statement)
            return typeof value === "function" ? value.bind(statement) : value
          }
          return (...values: unknown[]) => {
            if (
              /FROM \(SELECT 1\) seed|INSERT INTO execution_guards|INSERT INTO persistence_connection_records/i.test(
                text,
              )
            )
              plans.set(text, values)
            const original = statement.bind(...values)
            const wrapped = new Proxy(original, {
              get: (bound, key) => {
                if (
                  key === "run" &&
                  /INSERT INTO persistence_connection_records/i.test(text)
                )
                  return async () => {
                    await interruptWrite()
                    return bound.run()
                  }
                if (
                  (key === "raw" || key === "all") &&
                  /FROM \(SELECT 1\) seed/i.test(text)
                )
                  return async () => {
                    const action = beforeRead
                    beforeRead = undefined
                    await action?.()
                    return key === "raw" ? bound.raw() : bound.all()
                  }
                const value = Reflect.get(bound, key, bound)
                return typeof value === "function" ? value.bind(bound) : value
              },
            })
            statements.set(wrapped, original)
            return wrapped
          }
        },
      }),
    batch: async <A>(queries: D1PreparedStatement[]) => {
      await interruptWrite()
      return env.DB.batch<A>(
        queries.map((statement) => statements.get(statement) ?? statement),
      )
    },
    exec: (text) => env.DB.exec(text),
    withSession: (constraint) => env.DB.withSession(constraint),
    dump: () => env.DB.dump(),
  }
  const sequence = Ref.makeUnsafe(0)
  await Effect.runPromise(
    Effect.gen(function* () {
      const db = drizzle(env.DB)
      const machines = yield* Machines
      const sessions = yield* Sessions
      const execution = yield* Execution
      const admission = yield* Admission
      const connections = yield* ConnectionStore.ConnectionStore
      const crypto = yield* CredentialCrypto
      const issued = yield* crypto.issue
      const connectorId = P.MachineId.make("connector")
      const machineId = P.MachineId.make("executor")
      let incarnationId = P.IncarnationId.make("process-one")
      for (const id of [connectorId, machineId]) {
        yield* machines.register({
          machineId: id,
          name: id,
          capabilities: [],
          credentialHash: issued.hash,
        })
        yield* machines.connect(id, {
          machineId: id,
          incarnationId,
          protocolVersion: 1,
        })
      }
      const scope = { workspaceId: "workspace", connectionId: "discord" }
      const owner = { workspaceId: scope.workspaceId, connectorId }
      const target = { ...scope, threadId: "channel", actorId: "owner" }
      for (const connectionId of [scope.connectionId, "empty", "seed-race"]) {
        yield* connections.designate(owner, { connectionId })
        yield* Effect.promise(() =>
          db
            .insert(connectionPolicies)
            .values({
              ...scope,
              connectionId,
              actorIds: JSON.stringify([target.actorId]),
              producerMachineIds: JSON.stringify([machineId]),
              targetMachineId: machineId,
              revision: 1,
            })
            .run(),
        )
      }
      const credential = yield* (yield* ClientCredentialStore).issue({
        clientId: ClientId.make("connector-client"),
        name: "Connector fixture",
        expiresAt: 4_000_000_000_000,
        grants: [
          {
            _tag: "Connector",
            workspaceId: scope.workspaceId,
            connectorId,
            ownershipGeneration: 1,
            connectionIds: [scope.connectionId],
          },
        ],
      })
      const handler = yield* makeMentionPolicyHandler
      const call = Effect.fnUntraced(function* (
        path: string,
        body: unknown,
        principal = "connector",
      ) {
        const isClient = principal === "client"
        const response = yield* handler(
          new Request(`https://chad.example/api/connections/${path}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${Redacted.value(isClient ? credential.credential : issued.token)}`,
              ...(isClient
                ? { "x-chad-client-id": "connector-client" }
                : { "x-chad-machine-id": principal }),
            },
            body: JSON.stringify(body),
          }),
        )
        if (response === undefined)
          return yield* Effect.die("Missing mention response")
        expect(response.headers.get("cache-control")).toBe("no-store")
        const value: unknown = yield* Effect.promise(() => response.json())
        return { status: response.status, value }
      })
      const read = (threadId = target.threadId) =>
        call("mentions/read", { ...target, threadId })
      const start = Effect.fnUntraced(function* (
        id: string,
        options: {
          to?: "on" | "off"
          kind?: "channel" | "thread" | "direct"
          known?: boolean
          threadId?: string
          connectionId?: string
        } = {},
      ) {
        const sessionId = P.SessionId.make(`session:${id}`)
        yield* sessions.create({
          sessionId,
          threadId: P.ThreadId.make(`canonical:${id}`),
          machineId,
        })
        const trustedTarget = {
          ...target,
          threadId: options.threadId ?? target.threadId,
          connectionId: options.connectionId ?? scope.connectionId,
          eventId: id,
        }
        const requestKey = P.RequestKey.make(`request:${id}`)
        yield* admission.receive({
          connector: {
            ...owner,
            connectionId: trustedTarget.connectionId,
            actorId: target.actorId,
            threadId: trustedTarget.threadId,
            eventId: id,
          },
          machineId,
          sessionId,
          requestKey,
          turnId: P.TurnId.make(`turn:${id}`),
          command: "mention",
          payload: {
            _tag: "Command",
            command: "mention",
            target: trustedTarget,
            ...(options.to === undefined ? {} : { to: options.to }),
            mention: {
              ...(options.kind === undefined ? {} : { kind: options.kind }),
              known: options.known ?? false,
            },
          },
        })
        const claimed = yield* execution.claim(machineId, {
          requestKey,
          incarnationId,
          operationId: P.OperationId.make(`claim:${id}`),
        })
        if (claimed._tag !== "Granted")
          return yield* Effect.die(`Missing claim ${id}`)
        return claimed.execution
      })
      const command = (ref: P.ExecutionRef) =>
        call("commands/mention", { execution: ref }, machineId)
      expect((yield* read()).value).toEqual({
        initialized: false,
        listed: false,
      })
      const absent = yield* start("no-baseline", {
        kind: "channel",
        to: "off",
        connectionId: "empty",
      })
      expect((yield* command(absent)).value).toEqual({
        error: { reason: "UnavailableCapability" },
      })
      expect(
        (yield* call(
          "mentions/initialize",
          { ...scope, channels: ["channel", "untouched"] },
          "client",
        )).value,
      ).toEqual({ initialized: true })
      expect((yield* read()).value).toEqual({ initialized: true, listed: true })
      expect(
        (yield* call("mentions/read", { ...target, actorId: "intruder" }))
          .status,
      ).toBe(403)
      expect((yield* call("mentions/read", target, machineId)).status).toBe(403)
      expect(
        (yield* call(
          "mentions/read",
          { ...target, workspaceId: "other" },
          "client",
        )).status,
      ).toBe(403)
      expect(
        (yield* call(
          "mentions/initialize",
          { ...scope, connectionId: "empty", channels: [] },
          "client",
        )).status,
      ).toBe(403)
      expect(
        (yield* call("mentions/initialize", {
          ...scope,
          channels: Array.from(
            { length: 100 },
            (_, i) => `${i}${"x".repeat(1000)}`,
          ),
        })).status,
      ).toBe(400)
      expect(
        yield* Effect.flip(
          connections.update(owner, {
            connectionId: scope.connectionId,
            shardId: "mention-policy/v1/baseline",
            expectedRevision: 1,
            resume: null,
          }),
        ),
      ).toMatchObject({ reason: "forbidden" })
      const first = yield* start("first-on", { to: "on", kind: "channel" })
      expect(
        (yield* call(
          "commands/mention",
          { execution: first, threadId: "untouched", to: "off" },
          machineId,
        )).status,
      ).toBe(400)
      const firstResult = yield* command(first)
      expect(firstResult.value).toEqual({
        summary: Messages.mentionChanged(true, true),
      })
      expect((yield* read()).value).toEqual({
        initialized: true,
        listed: false,
      })
      expect((yield* read("untouched")).value).toEqual({
        initialized: true,
        listed: true,
      })
      expect(
        (yield* call("mentions/initialize", {
          ...scope,
          channels: ["replacement"],
        })).status,
      ).toBe(200)
      expect((yield* read("replacement")).value).toEqual({
        initialized: true,
        listed: false,
      })
      expect((yield* read("untouched")).value).toEqual({
        initialized: true,
        listed: true,
      })
      const later = yield* start("later-off", { to: "off", kind: "thread" })
      expect((yield* command(later)).value).toEqual({
        summary: Messages.mentionChanged(false, true),
      })
      expect(yield* command(first)).toEqual(firstResult)
      expect((yield* read()).value).toEqual({ initialized: true, listed: true })
      const direct = yield* start("direct", { to: "on", kind: "direct" })
      expect((yield* command(direct)).value).toEqual({
        summary: Messages.mentionDirect,
      })
      const unknown = yield* start("unknown", { to: "on" })
      expect((yield* command(unknown)).value).toEqual({
        summary: Messages.mentionUnchecked,
      })
      const query = yield* start("query", { kind: "channel" })
      expect((yield* command(query)).value).toEqual({
        summary: Messages.mentionState("listed"),
      })
      const kept = yield* start("kept", {
        kind: "thread",
        to: "on",
        known: true,
      })
      expect((yield* command(kept)).value).toEqual({
        summary: Messages.mentionSessionKept(true),
      })
      expect((yield* sessions.get(kept.sessionId)).ended).toBe(false)
      const knownQuery = yield* start("known-query", {
        kind: "thread",
        known: true,
      })
      expect((yield* command(knownQuery)).value).toEqual({
        summary: Messages.mentionState("session"),
      })
      const newQuery = yield* start("new-query", {
        kind: "channel",
        known: false,
      })
      expect((yield* command(newQuery)).value).toEqual({
        summary: Messages.mentionState("needed"),
      })
      // The first command is still unresolved while another session changes policy.
      // Reconciliation changes both process and attempt but not logical operation.
      yield* execution.interrupt(machineId, {
        execution: first,
        operationId: P.OperationId.make("interrupt"),
        reason: "fixture restart",
      })
      incarnationId = P.IncarnationId.make("process-two")
      yield* machines.connect(machineId, {
        machineId,
        incarnationId,
        protocolVersion: 1,
      })
      const resumed = yield* execution.reconcile(machineId, {
        execution: first,
        incarnationId,
        operationId: P.OperationId.make("reconcile"),
        authorization: {
          _tag: "PredecessorStopped",
          evidence: "Fixture predecessor stopped",
        },
        note: "fixture restart",
      })
      if (resumed._tag !== "Resumed")
        return yield* Effect.die("Missing resumed command")
      // A newer off survives replay of the original on after reconciliation.
      const newest = yield* start("newest", { kind: "channel", to: "off" })
      yield* command(newest)
      expect(yield* command(resumed.execution)).toEqual(firstResult)
      expect((yield* read()).value).toEqual({ initialized: true, listed: true })
      expect((yield* command(first)).status).toBe(409)
      expect(
        (yield* call(
          "commands/mention",
          { execution: resumed.execution },
          "client",
        )).status,
      ).toBe(403)

      const competing = yield* start("competing", {
        kind: "channel",
        to: "off",
        threadId: "serialized",
      })
      const serialized = yield* start("serialized", {
        kind: "channel",
        to: "off",
        threadId: "serialized",
      })
      beforeWrite = async () => {
        expect((await Effect.runPromise(command(competing))).value).toEqual({
          summary: Messages.mentionChanged(false, true),
        })
      }
      // The first snapshot loses the policy revision race, retries, and reports
      // the later reality even though these commands belong to different sessions.
      expect((yield* command(serialized)).value).toEqual({
        summary: Messages.mentionChanged(false, false),
      })

      // Stop immediately before the atomic policy/ledger commit; neither may persist.
      const race = yield* start("approval-race", {
        kind: "channel",
        to: "on",
        threadId: "race-channel",
      })
      const savedBefore = yield* Effect.promise(() =>
        db.select().from(connectionRecords),
      )
      beforeWrite = async () => {
        await db
          .update(connectionPolicies)
          .set({ producerMachineIds: "[]" })
          .where(
            and(
              eq(connectionPolicies.workspaceId, scope.workspaceId),
              eq(connectionPolicies.connectionId, scope.connectionId),
            ),
          )
          .run()
      }
      expect((yield* command(race)).status).toBe(403)
      expect(
        yield* Effect.promise(() => db.select().from(connectionRecords)),
      ).toEqual(savedBefore)
      expect(
        yield* Effect.promise(() =>
          db
            .select()
            .from(T.operations)
            .where(
              and(
                eq(T.operations.sessionId, race.sessionId),
                eq(T.operations.kind, "Mention"),
              ),
            ),
        ),
      ).toEqual([])
      expect((yield* command(resumed.execution)).status).toBe(403)
      yield* Effect.promise(() =>
        db
          .update(connectionPolicies)
          .set({ producerMachineIds: JSON.stringify([machineId]) })
          .where(eq(connectionPolicies.connectionId, scope.connectionId))
          .run(),
      )
      for (const failure of ["stop", "reset", "revoke"] as const) {
        const ref = yield* start(`race-${failure}`, {
          kind: "channel",
          to: "off",
          threadId: `race-${failure}`,
        })
        beforeWrite = async () => {
          if (failure === "stop")
            await db
              .insert(T.controls)
              .values({
                sessionId: ref.sessionId,
                operationId: `stop:${failure}`,
                attemptId: ref.attemptId,
                control: JSON.stringify({ _tag: "Stop" }),
              })
              .run()
          else if (failure === "reset")
            await db
              .update(T.sessions)
              .set({ ended: true })
              .where(eq(T.sessions.sessionId, ref.sessionId))
              .run()
          else
            await db
              .update(T.machines)
              .set({ revoked: true })
              .where(eq(T.machines.machineId, machineId))
              .run()
        }
        expect((yield* command(ref)).status).toBe(403)
        expect(
          yield* Effect.promise(() =>
            db
              .select()
              .from(T.operations)
              .where(
                and(
                  eq(T.operations.sessionId, ref.sessionId),
                  eq(T.operations.kind, "Mention"),
                ),
              ),
          ),
        ).toEqual([])
        expect(
          yield* Effect.promise(() => db.select().from(connectionRecords)),
        ).toEqual(savedBefore)
      }
      beforeRead = async () => {
        await db
          .update(connectionPolicies)
          .set({ actorIds: "[]" })
          .where(eq(connectionPolicies.connectionId, scope.connectionId))
          .run()
      }
      expect((yield* read()).status).toBe(403)
      expect(beforeRead).toBeUndefined()
      yield* Effect.promise(() =>
        db
          .update(connectionPolicies)
          .set({ actorIds: JSON.stringify([target.actorId]) })
          .where(eq(connectionPolicies.connectionId, scope.connectionId))
          .run(),
      )
      beforeWrite = async () => {
        await db
          .update(connectionOwners)
          .set({ ownershipGeneration: 2 })
          .where(eq(connectionOwners.connectionId, "seed-race"))
          .run()
      }
      expect(
        (yield* call("mentions/initialize", {
          ...scope,
          connectionId: "seed-race",
          channels: ["private"],
        })).status,
      ).toBe(403)
      expect(
        yield* Effect.promise(() =>
          db
            .select()
            .from(connectionRecords)
            .where(eq(connectionRecords.connectionId, "seed-race")),
        ),
      ).toEqual([])
      const listedRecords = yield* connections.list(owner, {
        connectionId: scope.connectionId,
        limit: 50,
      })
      expect(listedRecords.items.map((record) => record.shardId)).toEqual(
        expect.arrayContaining(["mention-policy/v1/baseline"]),
      )
      expect(
        listedRecords.items.every((record) => record.shardId.length < 128),
      ).toBe(true)

      // Composition check: the public Worker exposes the same cloud-owned read.
      const publicRead = yield* Effect.promise(() =>
        worker.fetch(
          new Request("https://chad.example/api/connections/mentions/read", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${Redacted.value(issued.token)}`,
              "x-chad-machine-id": connectorId,
            },
            body: JSON.stringify(target),
          }),
          {
            DB: env.DB,
            OWNER_API_TOKEN: "fixture-worker-owner-".repeat(3),
            DASHBOARD_ORIGIN: "https://chad.example",
            CLUSTER_POOL: SELF,
            CLUSTER_GATEWAY_TOKEN: "entities-proof",
          },
        ),
      )
      expect(publicRead.status).toBe(200)
      expect(yield* Effect.promise(() => publicRead.json())).toEqual({
        initialized: true,
        listed: true,
      })
      const details: string[] = []
      for (const [text, values] of plans) {
        const plan = yield* Effect.promise(() =>
          env.DB.prepare(`EXPLAIN QUERY PLAN ${text}`)
            .bind(...values)
            .all<{ detail: string }>(),
        )
        details.push(...plan.results.map((row) => row.detail))
      }
      expect(
        details.some((detail) =>
          /SEARCH b USING INDEX sqlite_autoindex_persistence_connection_records_1/.test(
            detail,
          ),
        ),
      ).toBe(true)
      expect(
        details.some((detail) =>
          /SEARCH o USING INDEX sqlite_autoindex_persistence_connection_records_1/.test(
            detail,
          ),
        ),
      ).toBe(true)
      expect(
        details.filter((detail) =>
          /SCAN (?:p|b|o|a|m|s|r|c|execution_\w+|persistence_\w+|connection_\w+)(?: |$)/.test(
            detail,
          ),
        ),
      ).toEqual([])
      console.info(
        "Mention policy query plan indexes:",
        [
          ...new Set(details.filter((detail) => detail.startsWith("SEARCH "))),
        ].join("; "),
      )
    }).pipe(
      Effect.provide(live),
      Effect.provideService(D1Binding, binding),
      Effect.provideService(ExecutionRuntime, {
        now: Effect.succeed(1000),
        nextAttemptId: Ref.updateAndGet(sequence, (n) => n + 1).pipe(
          Effect.map((n) => P.AttemptId.make(`attempt:${n}`)),
        ),
      }),
    ),
  )
}, 30000)
