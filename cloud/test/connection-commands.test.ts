import { env } from "cloudflare:workers"
import { drizzle } from "drizzle-orm/d1"
import { eq } from "drizzle-orm"
import { Effect, Layer, Redacted, Schema } from "effect"
import { expect, it } from "vitest"
import * as SecretMessages from "../../src/plugins/request-secret/Messages.ts"
import {
  AccessTokens,
  Authentication,
  AuthenticationError,
  CredentialCrypto,
  MachineCredentials,
} from "../src/auth/Authentication.ts"
import { CredentialCryptoLive } from "../src/auth/Crypto.ts"
import * as AdmissionD1 from "../src/connections/AdmissionD1.ts"
import { Admission, Receive } from "../src/connections/Admission.ts"
import * as Commands from "../src/connections/Commands.ts"
import { makeCommandsHandler } from "../src/connections/CommandsHttp.ts"
import * as PluginTurns from "../src/connections/PluginTurns.ts"
import { connectionPolicies } from "../src/connections/schema.ts"
import {
  commandClaims,
  resetClaims,
  secretContinuations,
} from "../src/connections/commands-schema.ts"
import { canonical, retryConflict } from "../src/execution/D1Store.ts"
import { layerD1 } from "../src/execution/D1.ts"
import * as P from "../src/execution/Protocol.ts"
import { initialSnapshot } from "../src/execution/Snapshot.ts"
import {
  Execution,
  ExecutionRuntime,
  Machines,
  Sessions,
} from "../src/execution/Services.ts"
import * as T from "../src/execution/Tables.ts"
import * as ConnectionStore from "../src/persistence/ConnectionStore.ts"
import { connectionOwners } from "../src/persistence/schema.ts"
import { D1Binding } from "../src/storage/D1.ts"
import { sourceReceipts } from "../src/import/execution-schema.ts"
import { SELF, evictDurableObject } from "cloudflare:test"
import * as Pool from "../src/entities/PoolClients.ts"

const token = "fixture-command-machine-".repeat(8)
const base = Layer.mergeAll(
  layerD1,
  ConnectionStore.layer,
  CredentialCryptoLive,
  AdmissionD1.layer,
)
const credentials = Layer.effect(
  MachineCredentials,
  Effect.gen(function* () {
    const machines = yield* Machines
    return MachineCredentials.of({
      find: (id) =>
        machines.credentialVerifier(P.MachineId.make(id)).pipe(
          Effect.map((record) => ({
            hash: Redacted.value(record.credentialHash),
            revoked: record.revoked,
          })),
          Effect.catchTag("ExecutionError", (error) =>
            error.reason === "NotFound"
              ? Effect.succeed(undefined)
              : Effect.fail(new AuthenticationError({ reason: "unavailable" })),
          ),
          Effect.catchTag("ExecutionStorageError", () =>
            Effect.fail(new AuthenticationError({ reason: "unavailable" })),
          ),
        ),
    })
  }),
).pipe(Layer.provide(base))
const authentication = Authentication.layer({
  ownerToken: Redacted.make("fixture-owner-".repeat(8)),
}).pipe(
  Layer.provide(
    Layer.mergeAll(
      credentials,
      CredentialCryptoLive,
      Layer.succeed(AccessTokens, {
        verify: () =>
          Effect.fail(new AuthenticationError({ reason: "unauthenticated" })),
      }),
    ),
  ),
)
const authority = PluginTurns.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(base, authentication)),
)
const layer = Commands.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      authority,
      Commands.secretContinuationD1Layer.pipe(Layer.provide(authority)),
    ),
  ),
)

it("claims local commands without arguments, refuses stale secret forms and atomically deduplicates session-bound continuation and reset-chain hooks", async () => {
  let beforeMutation: (() => Promise<void>) | undefined
  const statements = new WeakMap<D1PreparedStatement, D1PreparedStatement>()
  const interrupt = async () => {
    const operation = beforeMutation
    beforeMutation = undefined
    await operation?.()
  }
  const binding: D1Database = {
    prepare: (text) =>
      new Proxy(env.DB.prepare(text), {
        get: (statement, key) => {
          if (key !== "bind") {
            const value = Reflect.get(statement, key, statement)
            return typeof value === "function" ? value.bind(statement) : value
          }
          return (...values: unknown[]) => {
            const original = statement.bind(...values)
            const wrapped = new Proxy(original, {
              get: (bound, key) => {
                if (key === "raw")
                  return async (...args: Parameters<typeof bound.raw>) => {
                    if (
                      /^insert into "connection_(command_claims|secret_continuations)"/i.test(
                        text,
                      )
                    )
                      await interrupt()
                    return bound.raw(...args)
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
    batch: async <T>(queries: D1PreparedStatement[]) => {
      await interrupt()
      return env.DB.batch<T>(
        queries.map((query) => statements.get(query) ?? query),
      )
    },
    exec: (text) => env.DB.exec(text),
    withSession: (constraint) => env.DB.withSession(constraint),
    dump: () => env.DB.dump(),
  }
  await Effect.runPromise(
    Effect.gen(function* () {
      const db = drizzle(env.DB)
      const machineId = P.MachineId.make("connector")
      const machines = yield* Machines
      const crypto = yield* CredentialCrypto
      const hash = yield* crypto.hash(Redacted.make(token))
      for (const id of ["connector", "other"]) {
        const machine = P.MachineId.make(id)
        yield* machines.register({
          machineId: machine,
          credentialHash: hash,
          name: id,
          capabilities: [],
        })
        yield* machines.connect(machine, {
          machineId: machine,
          incarnationId: P.IncarnationId.make(`process-${id}`),
          protocolVersion: 1,
        })
      }
      yield* (yield* ConnectionStore.ConnectionStore).designate(
        { workspaceId: "workspace", connectorId: machineId },
        { connectionId: "discord" },
      )
      yield* Effect.promise(() =>
        db
          .insert(connectionPolicies)
          .values({
            workspaceId: "workspace",
            connectionId: "discord",
            revision: 1,
            actorIds: JSON.stringify(["owner"]),
          })
          .run(),
      )
      const target = {
        workspaceId: "workspace",
        connectionId: "discord",
        threadId: "thread",
        actorId: "owner",
      }
      const connector = {
        workspaceId: target.workspaceId,
        connectionId: target.connectionId,
        actorId: target.actorId,
        connectorId: machineId,
      }
      const handler = yield* makeCommandsHandler
      const call = Effect.fnUntraced(function* (
        path: string,
        body: unknown,
        machine = "connector",
      ) {
        const response = yield* handler(
          new Request(
            `https://chad.example/api/${path.startsWith("execution/") ? path : `connections/${path}`}`,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: `Bearer ${token}`,
                "x-chad-machine-id": machine,
              },
              body: JSON.stringify(body),
            },
          ),
        )
        if (response === undefined)
          return yield* Effect.die("Missing command response")
        const value: unknown = yield* Effect.promise(() => response.json())
        expect(response.headers.get("cache-control")).toBe("no-store")
        expect(JSON.stringify(value)).not.toContain(token)
        return { status: response.status, value }
      })
      expect((yield* call("current", target)).value).toEqual({ session: null })
      expect(
        yield* Effect.promise(() => db.select().from(T.sessions)),
      ).toHaveLength(0)
      const claims = yield* Effect.all(
        [
          call("commands/claim", {
            ...target,
            eventId: "interaction/claim",
            command: "model",
          }),
          call("commands/claim", {
            ...target,
            eventId: "interaction/claim",
            command: "model",
          }),
        ],
        { concurrency: "unbounded" },
      )
      expect(claims.map((result) => result.value)).toEqual(
        expect.arrayContaining([{ claimed: true }, { claimed: false }]),
      )
      expect(
        yield* Effect.promise(() => db.select().from(T.sessions)),
      ).toHaveLength(0)
      expect(
        (yield* call("commands/claim", {
          ...target,
          eventId: "interaction/no-args",
          command: "model",
          args: "private",
        })).status,
      ).toBe(400)
      expect(
        (yield* call("commands/claim", {
          ...target,
          eventId: "interaction/admin",
          command: "admin",
        })).status,
      ).toBe(400)
      expect(
        (yield* call("commands/claim", {
          ...target,
          eventId: "interaction/claim",
          command: "safe",
        })).status,
      ).toBe(409)
      const secret = {
        ...target,
        eventId: "interaction/secret",
        name: "FIXTURE_API_KEY",
        tag: "aaaaaaaaaaaa",
        reloaded: false,
      }
      expect((yield* call("commands/continue-secret", secret)).value).toEqual({
        accepted: false,
      })
      expect(
        yield* Effect.promise(() => db.select().from(T.sessions)),
      ).toHaveLength(0)
      const plugins = yield* PluginTurns.PluginTurns
      const session = yield* plugins.resolve(machineId, target)
      const sourceSessionId = P.SessionId.make(
        "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      )
      const nativeState = {
        version: 1,
        sourceSessionId,
        thread: `discord:${target.threadId}`,
        kind: "thread",
        chunks: {},
        generation: 0,
        fingerprint: null,
        lastMessageId: null,
        lastMessageAt: null,
        tasks: [],
      }
      yield* Effect.promise(() =>
        db
          .update(T.sessions)
          .set({
            snapshot: canonical({
              ...initialSnapshot(),
              nativeState,
            }),
          })
          .where(eq(T.sessions.sessionId, session.sessionId))
          .run(),
      )
      expect(
        (yield* call("commands/continue-secret", {
          ...secret,
          eventId: "interaction/forged-alias",
        })).value,
      ).toEqual({ accepted: false })
      yield* Effect.promise(() =>
        db
          .insert(sourceReceipts)
          .values({
            workspaceId: target.workspaceId,
            kind: "sessions",
            sourceKey: sourceSessionId,
            sessionId: session.sessionId,
            turnId: null,
            importId: "fixture",
            planDigest: "fixture-digest",
            value: canonical({ nativeState: { sourceSessionId } }),
          })
          .run(),
      )
      const secretResults = yield* Effect.all(
        [
          call("commands/continue-secret", secret),
          call("commands/continue-secret", secret),
        ],
        { concurrency: "unbounded" },
      )
      expect(secretResults.map((result) => result.status)).toEqual([200, 200])
      const continued = yield* Schema.decodeUnknownEffect(
        Commands.SecretResult,
      )(secretResults[0]?.value)
      expect(continued.accepted).toBe(true)
      expect(secretResults[1]?.value).toEqual(continued)
      const execution = yield* Execution
      const work = () =>
        execution.listWork(machineId, {
          incarnationId: P.IncarnationId.make("process-connector"),
          after: null,
          limit: 100,
        })
      expect((yield* work()).requests).toHaveLength(1)
      const rows = yield* Effect.promise(() => db.select().from(T.requests))
      expect(rows[0]?.prompt).toBe(
        SecretMessages.secretSavedPrompt(secret.name, false),
      )
      expect(continued).toMatchObject({
        accepted: true,
        request: { payload: { _tag: "Plugin", plugin: "request-secret" } },
      })
      expect(
        (yield* call("commands/continue-secret", {
          ...secret,
          value: "not-a-real-secret",
        })).status,
      ).toBe(400)
      const admission = yield* Admission
      const reset = (id: string, currentId: P.SessionId) =>
        admission.receive({
          connector,
          machineId,
          sessionId: currentId,
          requestKey: P.RequestKey.make(id),
          turnId: P.TurnId.make(id),
          payload: { _tag: "Message", source: "fixture", text: "" },
          command: "reset",
        })
      const firstReset = yield* reset("reset-one", session.sessionId)
      if (firstReset._tag !== "Reset")
        return yield* Effect.die("Missing reset receipt")
      const secondReset = yield* reset(
        "reset-two",
        firstReset.session.sessionId,
      )
      if (secondReset._tag !== "Reset")
        return yield* Effect.die("Missing second reset receipt")
      expect(secondReset.reset).toEqual({
        previousSessionId: firstReset.session.sessionId,
        operationId: "reset-two",
      })
      const resetInput = {
        ...target,
        sessionId: secondReset.session.sessionId,
        operationId: secondReset.reset.operationId,
      }
      const identity = {
        machineId,
        incarnationId: P.IncarnationId.make("process-connector"),
      }
      const machineResetInput = {
        identity,
        sessionId: resetInput.sessionId,
        operationId: resetInput.operationId,
      }
      const inbox = yield* call("execution/resets/list", {
        identity,
        limit: 20,
      })
      expect(inbox.status).toBe(200)
      expect(inbox.value).toMatchObject({
        items: [
          {
            session: { sessionId: resetInput.sessionId },
            target,
            kind: "thread",
          },
        ],
        next: null,
      })
      const restartedHandler = yield* makeCommandsHandler.pipe(
        Effect.provide(layer.pipe(Layer.fresh)),
      )
      const replayInbox = yield* restartedHandler(
        new Request("https://chad.example/api/execution/resets/list", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
            "x-chad-machine-id": machineId,
          },
          body: JSON.stringify({ identity, limit: 20 }),
        }),
      )
      if (replayInbox === undefined)
        return yield* Effect.die("Missing reset inbox replay")
      expect(replayInbox.status).toBe(200)
      expect(yield* Effect.promise(() => replayInbox.json())).toEqual(
        inbox.value,
      )
      // Finding metadata on a newer session must not bypass validation of
      // older links, and a current session's observed kind takes precedence.
      yield* Effect.promise(() =>
        db
          .update(T.sessions)
          .set({
            snapshot: canonical({
              ...initialSnapshot(),
              reset: secondReset.reset,
              nativeState: { ...nativeState, kind: "direct" },
            }),
          })
          .where(eq(T.sessions.sessionId, secondReset.session.sessionId))
          .run(),
      )
      expect(
        (yield* call("execution/resets/list", { identity, limit: 20 })).value,
      ).toMatchObject({ items: [{ kind: "direct" }] })
      for (const mismatch of [
        { machineId: P.MachineId.make("other") },
        { threadId: P.ThreadId.make("foreign-canonical-thread") },
        { successorId: secondReset.session.sessionId },
      ]) {
        yield* Effect.promise(() =>
          db
            .update(T.sessions)
            .set(mismatch)
            .where(eq(T.sessions.sessionId, session.sessionId))
            .run(),
        )
        expect(
          (yield* call("execution/resets/list", { identity, limit: 20 }))
            .status,
        ).toBe(409)
        yield* Effect.promise(() =>
          db
            .update(T.sessions)
            .set({
              machineId,
              threadId: session.threadId,
              successorId: firstReset.session.sessionId,
              ended: true,
            })
            .where(eq(T.sessions.sessionId, session.sessionId))
            .run(),
        )
      }
      expect(
        (yield* call("execution/resets/list", {
          identity: { ...identity, incarnationId: "stale" },
          limit: 20,
        })).status,
      ).toBe(409)
      const peek = yield* call("execution/resets/peek", machineResetInput)
      expect(peek.status).toBe(200)
      expect(peek.value).toMatchObject({
        claimed: false,
        entries: [
          { previousSessionId: session.sessionId, claimed: false },
          { previousSessionId: firstReset.session.sessionId, claimed: false },
        ],
      })
      expect(
        yield* Effect.promise(() => db.select().from(resetClaims)),
      ).toHaveLength(0)
      expect(
        (yield* call("execution/resets/claim", {
          ...machineResetInput,
          actorId: "owner",
        })).status,
      ).toBe(400)
      const resetResults = yield* Effect.all(
        [
          call("execution/resets/claim", machineResetInput),
          call("execution/resets/claim", machineResetInput),
        ],
        { concurrency: "unbounded" },
      )
      expect(resetResults).toEqual([
        expect.objectContaining({ status: 200 }),
        expect.objectContaining({ status: 200 }),
      ])
      const resetReceipts = yield* Effect.forEach(resetResults, (result) =>
        Schema.decodeUnknownEffect(Commands.ResetClaimResult)(result.value),
      )
      expect(resetReceipts.map((result) => result.claimed).sort()).toEqual([
        false,
        true,
      ])
      for (const receipt of resetReceipts) {
        expect(receipt.entries.map((entry) => entry.previousSessionId)).toEqual(
          [session.sessionId, firstReset.session.sessionId],
        )
        expect(receipt.entries.map((entry) => entry.claimed)).toEqual([
          receipt.claimed,
          receipt.claimed,
        ])
      }
      expect(
        yield* Effect.promise(() => db.select().from(resetClaims)),
      ).toHaveLength(2)
      expect(
        (yield* call("execution/resets/list", { identity, limit: 20 })).value,
      ).toEqual({ items: [], next: null })
      expect(
        (yield* call("commands/claim-reset", {
          ...resetInput,
          operationId: "forged",
        })).value,
      ).toEqual({ claimed: false, entries: [], next: null })
      expect(
        (yield* call("commands/continue-secret", {
          ...secret,
          eventId: "interaction/stale",
        })).value,
      ).toEqual({ accepted: false })
      expect((yield* call("commands/continue-secret", secret)).value).toEqual(
        continued,
      )
      expect((yield* work()).requests).toHaveLength(0)
      const sessions = yield* Sessions
      const raceId = secondReset.session.sessionId
      const racingReset = Effect.gen(function* () {
        const before = yield* sessions.get(raceId)
        return yield* sessions.reset({
          sessionId: raceId,
          successorId: P.SessionId.make("race-successor"),
          operationId: P.OperationId.make("race-reset"),
          expectedRevision: before.revision,
        })
      }).pipe(retryConflict)
      const racingSecret = call("commands/continue-secret", {
        ...secret,
        eventId: "interaction/race",
        tag: raceId,
      })
      const [raceResponse] = yield* Effect.all([racingSecret, racingReset], {
        concurrency: "unbounded",
      })
      expect(raceResponse.status).toBe(200)
      expect((yield* work()).requests).toHaveLength(0)
      const longTarget = { ...target, threadId: "long-thread" }
      const longSession = yield* plugins.resolve(machineId, longTarget)
      const predecessors = Array.from({ length: 101 }, (_, index) =>
        P.SessionId.make(`long-old-${index}`),
      )
      for (let offset = 0; offset < predecessors.length; offset += 10) {
        yield* Effect.promise(() =>
          db
            .insert(T.sessions)
            .values(
              predecessors.slice(offset, offset + 10).map((id, localIndex) => {
                const index = offset + localIndex
                const previousId = predecessors[index - 1]
                return {
                  sessionId: id,
                  threadId: longSession.threadId,
                  machineId,
                  ended: true,
                  successorId: predecessors[index + 1] ?? longSession.sessionId,
                  snapshot: canonical({
                    ...initialSnapshot(),
                    ...(previousId === undefined
                      ? {}
                      : {
                          reset: {
                            previousSessionId: previousId,
                            operationId: `long-reset-${index}`,
                          },
                        }),
                  }),
                }
              }),
            )
            .run(),
        )
      }
      yield* Effect.promise(() =>
        db
          .update(T.sessions)
          .set({
            snapshot: canonical({
              ...initialSnapshot(),
              reset: {
                previousSessionId: predecessors[100],
                operationId: "long-head",
              },
            }),
          })
          .where(eq(T.sessions.sessionId, longSession.sessionId))
          .run(),
      )
      const longInput = {
        ...longTarget,
        sessionId: longSession.sessionId,
        operationId: "long-head",
      }
      expect(
        (yield* call("execution/resets/list", { identity, limit: 20 })).value,
      ).toMatchObject({
        items: expect.arrayContaining([
          expect.objectContaining({
            session: longSession,
            target: longTarget,
            kind: null,
          }),
        ]),
      })
      expect(
        (yield* call("commands/claim-reset", {
          ...longInput,
          cursor: "forged-cursor",
        })).status,
      ).toBe(409)
      const firstPageResponse = yield* call("commands/claim-reset", longInput)
      expect(firstPageResponse).toMatchObject({ status: 200 })
      const firstPage = yield* Schema.decodeUnknownEffect(
        Commands.ResetClaimResult,
      )(firstPageResponse.value)
      expect(firstPage.entries).toHaveLength(100)
      expect(firstPage.next).not.toBeNull()
      const replayPageResponse = yield* call("commands/claim-reset", longInput)
      expect(replayPageResponse).toMatchObject({ status: 200 })
      const replayPage = yield* Schema.decodeUnknownEffect(
        Commands.ResetClaimResult,
      )(replayPageResponse.value)
      expect(
        replayPage.entries.map((entry) => entry.previousSessionId),
      ).toEqual(firstPage.entries.map((entry) => entry.previousSessionId))
      expect(replayPage.entries.every((entry) => !entry.claimed)).toBe(true)
      const lastPageResponse = yield* call("commands/claim-reset", {
        ...longInput,
        cursor: firstPage.next,
      })
      expect(lastPageResponse).toMatchObject({ status: 200 })
      const lastPage = yield* Schema.decodeUnknownEffect(
        Commands.ResetClaimResult,
      )(lastPageResponse.value)
      expect(lastPage.next).toBeNull()
      expect(
        [...lastPage.entries, ...firstPage.entries].map(
          (entry) => entry.previousSessionId,
        ),
      ).toEqual(predecessors)
      yield* reset("long-next-reset", longSession.sessionId)
      expect(
        (yield* call("commands/claim-reset", {
          ...longInput,
          cursor: firstPage.next,
        })).status,
      ).toBe(409)
      const unknown = yield* sessions.create({
        sessionId: P.SessionId.make("unmapped-reset-base"),
        threadId: P.ThreadId.make("unmapped-reset-thread"),
        machineId,
      })
      const unknownReset = yield* reset("unmapped-reset", unknown.sessionId)
      if (unknownReset._tag !== "Reset")
        return yield* Effect.die("Missing unmapped reset")
      const unknownInput = {
        identity,
        sessionId: unknownReset.session.sessionId,
        operationId: unknownReset.reset.operationId,
      }
      const unknownInbox = yield* Schema.decodeUnknownEffect(
        Commands.ResetListResult,
      )((yield* call("execution/resets/list", { identity, limit: 20 })).value)
      expect(unknownInbox.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            session: unknownReset.session,
            target: null,
            kind: null,
          }),
        ]),
      )
      expect(
        (yield* call("execution/resets/peek", unknownInput)).value,
      ).toMatchObject({
        claimed: false,
        entries: [{ previousSessionId: unknown.sessionId }],
      })
      expect((yield* call("execution/resets/claim", unknownInput)).status).toBe(
        409,
      )
      const foreignTarget = { ...target, threadId: "foreign-thread" }
      const foreignBase = yield* plugins.resolve(machineId, foreignTarget)
      yield* sessions.reassign({
        sessionId: foreignBase.sessionId,
        machineId: P.MachineId.make("other"),
        expectedRevision: foreignBase.revision,
      })
      const foreignResetInput = Receive.make({
        connector,
        machineId,
        sessionId: foreignBase.sessionId,
        requestKey: P.RequestKey.make("foreign-reset"),
        turnId: P.TurnId.make("foreign-reset"),
        payload: { _tag: "Message", source: "fixture", text: "" },
        command: "reset",
      })
      const foreignReset = yield* admission.receive(foreignResetInput)
      if (foreignReset._tag !== "Reset")
        return yield* Effect.die("Missing assigned-machine reset")
      yield* Effect.promise(() =>
        db
          .insert(sourceReceipts)
          .values({
            workspaceId: target.workspaceId,
            kind: "commands",
            sourceKey: "interaction/imported-foreign",
            sessionId: foreignBase.sessionId,
            turnId: null,
            importId: "fixture",
            planDigest: "fixture-digest",
            value: canonical({
              event_key: "interaction/imported-foreign",
              thread: `discord:${foreignTarget.threadId}`,
              ran_at: 1000,
            }),
          })
          .run(),
      )
      expect(
        (yield* call("commands/claim", {
          ...foreignTarget,
          eventId: "interaction/imported-foreign",
          command: "model",
        })).value,
      ).toEqual({ claimed: false })
      expect((yield* call("current", foreignTarget)).value).toMatchObject({
        session: { machineId: "other" },
      })
      expect(
        (yield* call("commands/continue-secret", {
          ...secret,
          ...foreignTarget,
          eventId: "interaction/foreign-secret",
          tag: foreignReset.session.sessionId,
        })).value,
      ).toEqual({ accepted: false })
      expect(
        (yield* execution.listWork(P.MachineId.make("other"), {
          incarnationId: P.IncarnationId.make("process-other"),
          after: null,
          limit: 100,
        })).requests,
      ).toHaveLength(0)
      expect(
        (yield* call("commands/claim-reset", {
          ...foreignTarget,
          sessionId: foreignReset.session.sessionId,
          operationId: foreignReset.reset.operationId,
        })).status,
      ).toBe(403)
      const otherIdentity = {
        machineId: P.MachineId.make("other"),
        incarnationId: P.IncarnationId.make("process-other"),
      }
      const foreignInbox = yield* call(
        "execution/resets/list",
        { identity: otherIdentity, limit: 20 },
        "other",
      )
      expect(foreignInbox.value).toMatchObject({
        items: [
          { session: foreignReset.session, target: foreignTarget, kind: null },
        ],
        next: null,
      })
      const foreignInput = {
        identity: otherIdentity,
        sessionId: foreignReset.session.sessionId,
        operationId: foreignReset.reset.operationId,
      }
      expect(
        (yield* call("execution/resets/peek", foreignInput, "other")).status,
      ).toBe(200)
      expect((yield* call("execution/resets/claim", foreignInput)).status).toBe(
        403,
      )
      expect(
        (yield* call("execution/resets/claim", foreignInput, "other")).value,
      ).toMatchObject({ claimed: true })
      yield* sessions.reassign({
        sessionId: foreignReset.session.sessionId,
        machineId,
        expectedRevision: foreignReset.session.revision,
      })
      expect(
        yield* admission.receive({
          ...foreignResetInput,
          machineId: P.MachineId.make("other"),
          sessionId: foreignReset.session.sessionId,
        }),
      ).toEqual(foreignReset)
      expect(
        (yield* call("commands/claim", {
          ...target,
          actorId: "stranger",
          eventId: "interaction/no-owner",
          command: "safe",
        })).status,
      ).toBe(403)
      expect(
        (yield* call("commands/continue-secret", secret, "other")).status,
      ).toBe(403)
      const currentSession = yield* plugins.current(machineId, target)
      if (currentSession === null)
        return yield* Effect.die("Missing current session")
      const continuations = yield* Effect.promise(() =>
        db.select().from(secretContinuations),
      )
      for (const kind of ["claim", "reject", "continue"] as const) {
        yield* Effect.promise(() =>
          db.update(connectionOwners).set({ ownershipGeneration: 1 }),
        )
        beforeMutation = async () => {
          await db.update(connectionOwners).set({ ownershipGeneration: 2 })
        }
        const tag =
          kind === "reject" ? "unknown-session" : currentSession.sessionId
        const response = yield* call(
          kind === "claim" ? "commands/claim" : "commands/continue-secret",
          kind === "claim"
            ? { ...target, eventId: "interaction/stale-claim", command: "safe" }
            : {
                ...secret,
                eventId: `interaction/stale-${kind}`,
                tag,
              },
        )
        expect(beforeMutation).toBeUndefined()
        expect(response.status).toBe(403)
        expect(
          yield* Effect.promise(() => db.select().from(secretContinuations)),
        ).toEqual(continuations)
        expect(
          yield* Effect.promise(() => db.select().from(commandClaims)),
        ).toHaveLength(1)
        expect((yield* work()).requests).toHaveLength(0)
      }
      yield* Effect.promise(() =>
        db.update(connectionOwners).set({ ownershipGeneration: 3 }),
      )
      beforeMutation = async () => {
        await db.update(connectionOwners).set({ ownershipGeneration: 4 })
      }
      const staleClaim = yield* (yield* Commands.Commands)
        .claim(
          {
            workspaceId: target.workspaceId,
            connectorId: machineId,
            ownershipGeneration: 3,
          },
          {
            ...target,
            eventId: "interaction/stale-replacement",
            command: "safe",
          },
        )
        .pipe(Effect.result)
      expect(beforeMutation).toBeUndefined()
      expect(staleClaim._tag).toBe("Failure")
      expect(
        yield* Effect.promise(() => db.select().from(commandClaims)),
      ).toHaveLength(1)
      yield* Effect.promise(() =>
        db.update(connectionOwners).set({ ownershipGeneration: 1 }),
      )
      yield* Effect.promise(() =>
        db
          .update(connectionPolicies)
          .set({ actorIds: "[]", revision: 2 })
          .run(),
      )
      expect(
        (yield* call("commands/continue-secret", {
          ...secret,
          eventId: "interaction/revoked-owner",
        })).status,
      ).toBe(403)
      expect((yield* work()).requests).toHaveLength(0)
      expect(
        yield* Effect.promise(() => db.select().from(commandClaims)),
      ).toHaveLength(1)
      yield* machines.revoke(machineId)
      expect((yield* call("current", target)).status).toBe(401)
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(D1Binding, binding),
      Effect.provideService(ExecutionRuntime, {
        now: Effect.succeed(1000),
        nextAttemptId: Effect.succeed(P.AttemptId.make("attempt")),
      }),
    ),
  )
})

it("routes secret continuation through the persisted session mailbox and does not fall back or poison deduplication when the pool is unavailable", async () => {
  const routed = (binding: Pick<Fetcher, "fetch">) =>
    Commands.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          authority,
          Pool.continuationsThroughPool.pipe(
            Layer.provide(Pool.layer(binding, Redacted.make("entities-proof"))),
          ),
        ),
      ),
      Layer.fresh,
    )
  const live = routed(SELF)
  await Effect.runPromise(
    Effect.gen(function* () {
      const machineId = P.MachineId.make("connector")
      const hash = yield* (yield* CredentialCrypto).hash(Redacted.make(token))
      yield* (yield* Machines).register({
        machineId,
        name: "Connector",
        credentialHash: hash,
        capabilities: [],
      })
      yield* (yield* Machines).connect(machineId, {
        machineId,
        incarnationId: P.IncarnationId.make("process"),
        protocolVersion: 1,
      })
      yield* (yield* ConnectionStore.ConnectionStore).designate(
        { workspaceId: "workspace", connectorId: machineId },
        { connectionId: "discord" },
      )
      const db = drizzle(env.DB)
      yield* Effect.promise(() =>
        db
          .insert(connectionPolicies)
          .values({
            workspaceId: "workspace",
            connectionId: "discord",
            revision: 1,
            actorIds: '["owner"]',
          })
          .run(),
      )
      const target = {
        workspaceId: "workspace",
        connectionId: "discord",
        threadId: "thread",
        actorId: "owner",
      }
      const session = yield* (yield* PluginTurns.PluginTurns).resolve(
        machineId,
        target,
      )
      const request = {
        ...target,
        eventId: "interaction/persisted-secret",
        name: "FIXTURE_API_KEY",
        tag: session.sessionId,
        reloaded: true,
      }
      const handle = yield* makeCommandsHandler
      const call = (handler: typeof handle, input: typeof request) =>
        handler(
          new Request(
            "https://chad.example/api/connections/commands/continue-secret",
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: `Bearer ${token}`,
                "x-chad-machine-id": machineId,
              },
              body: JSON.stringify(input),
            },
          ),
        )
      const accepted = yield* call(handle, request)
      if (accepted === undefined)
        return yield* Effect.die("Missing continuation response")
      expect(accepted.status).toBe(200)
      const receipt = yield* Schema.decodeUnknownEffect(Commands.SecretResult)(
        yield* Effect.promise(() => accepted.json()),
      )
      expect(receipt.accepted).toBe(true)
      yield* Effect.promise(() =>
        evictDurableObject(
          env.ClusterEntity.getByName(`12:CloudSession${session.sessionId}`),
        ),
      )
      const replay = yield* call(handle, request)
      if (replay === undefined)
        return yield* Effect.die("Missing mailbox replay")
      expect(yield* Effect.promise(() => replay.json())).toEqual(receipt)
      const unavailable = yield* makeCommandsHandler.pipe(
        Effect.provide(
          routed({
            fetch: async () =>
              Response.json(
                { error: { reason: "unavailable" } },
                { status: 503 },
              ),
          }),
        ),
      )
      const failed = yield* call(unavailable, {
        ...request,
        eventId: "interaction/pool-outage",
      })
      expect(failed?.status).toBe(503)
      expect(
        yield* Effect.promise(() => db.select().from(T.requests)),
      ).toHaveLength(1)
      expect(
        yield* Effect.promise(() => db.select().from(secretContinuations)),
      ).toHaveLength(1)
      const recovered = yield* call(handle, {
        ...request,
        eventId: "interaction/pool-outage",
      })
      expect(recovered?.status).toBe(200)
      expect(
        yield* Effect.promise(() => db.select().from(T.requests)),
      ).toHaveLength(2)
    }).pipe(
      Effect.provide(live),
      Effect.provideService(D1Binding, env.DB),
      Effect.provideService(ExecutionRuntime, {
        now: Effect.succeed(1000),
        nextAttemptId: Effect.succeed(P.AttemptId.make("attempt")),
      }),
    ),
  )
}, 10000)
