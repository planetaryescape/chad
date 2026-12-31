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
import { WorkerPairing } from "../src/auth/WorkerPairing.ts"
import * as Connections from "../src/connections/Connections.ts"
import * as AdmissionD1 from "../src/connections/AdmissionD1.ts"
import * as Commands from "../src/connections/Commands.ts"
import * as PluginTurns from "../src/connections/PluginTurns.ts"
import { Admission, Receipt } from "../src/connections/Admission.ts"
import { makeConnectionsHandler } from "../src/connections/Http.ts"
import { layerD1 } from "../src/execution/D1.ts"
import { D1ExecutionStore } from "../src/execution/D1Store.ts"
import * as P from "../src/execution/Protocol.ts"
import {
  Execution,
  ExecutionRuntime,
  Machines,
  Sessions,
} from "../src/execution/Services.ts"
import * as Notices from "../src/persistence/Notices.ts"
import * as Chat from "../src/persistence/ChatOperations.ts"
import { ChatMediaStorage } from "../src/persistence/ChatMediaStorage.ts"
import { connectionPolicies } from "../src/connections/schema.ts"
import { commandClaims } from "../src/connections/commands-schema.ts"
import { sourceReceipts } from "../src/import/execution-schema.ts"
import * as ConnectionStore from "../src/persistence/ConnectionStore.ts"
import { connectionOwners } from "../src/persistence/schema.ts"
import { D1Binding } from "../src/storage/D1.ts"

const ownerToken = "fixture-owner-".repeat(8)
const machineToken = "fixture-machine-".repeat(8)
const machineId = P.MachineId.make("connector")
const executorId = P.MachineId.make("executor")
const pairing = WorkerPairing.layer.pipe(
  Layer.provide(D1ExecutionStore.layer),
  Layer.provide(CredentialCryptoLive),
)
const authentication = Authentication.layer({
  ownerToken: Redacted.make(ownerToken),
}).pipe(
  Layer.provide(
    Layer.mergeAll(
      CredentialCryptoLive,
      Layer.effect(
        MachineCredentials,
        Effect.gen(function* () {
          const crypto = yield* CredentialCrypto
          const hash = yield* crypto.hash(Redacted.make(machineToken))
          return MachineCredentials.of({
            find: (id) =>
              Effect.succeed(
                ["connector", "other"].includes(id)
                  ? { hash, revoked: false }
                  : undefined,
              ),
          })
        }),
      ).pipe(Layer.provide(CredentialCryptoLive)),
      Layer.succeed(AccessTokens, {
        verify: () =>
          Effect.fail(new AuthenticationError({ reason: "unauthenticated" })),
      }),
    ),
  ),
)

it("routes allowlisted messages from the designated connector to a separate executor with stable deduplication and control", async () => {
  await env.DB.exec(
    "CREATE TABLE IF NOT EXISTS connection_policies (workspace_id TEXT NOT NULL, connection_id TEXT NOT NULL, actor_ids TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(workspace_id, connection_id))",
  )
  await env.DB.exec(
    "CREATE TABLE IF NOT EXISTS connection_receipts (request_key TEXT PRIMARY KEY NOT NULL, input TEXT NOT NULL, receipt TEXT NOT NULL)",
  )
  await Effect.runPromise(
    Effect.gen(function* () {
      const machines = yield* Machines
      yield* machines.register(
        P.RegisterMachineInput.make({
          machineId,
          name: "Connector",
          capabilities: [],
          credentialHash: "fixture",
        }),
      )
      yield* machines.register(
        P.RegisterMachineInput.make({
          machineId: executorId,
          name: "Executor",
          capabilities: [],
          credentialHash: "fixture-executor",
        }),
      )
      yield* machines.connect(
        machineId,
        P.ConnectInput.make({
          machineId,
          incarnationId: P.IncarnationId.make("process"),
          protocolVersion: 1,
        }),
      )
      const handler = yield* makeConnectionsHandler
      const call = (route: string, body: unknown, machine?: string) =>
        handler(
          new Request(`https://chad.example/api/connections/${route}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${machine === undefined ? ownerToken : machineToken}`,
              ...(machine === undefined
                ? {}
                : { "x-chad-machine-id": machine }),
            },
            body: JSON.stringify(body),
          }),
        )
      const config = {
        workspaceId: "workspace",
        connectionId: "discord",
        connectorId: machineId,
        targetMachineId: executorId,
        actorIds: ["owner"],
        expectedRevision: 0,
      }
      expect((yield* call("configure", config, "connector"))?.status).toBe(401)
      expect(
        (yield* call("configure", {
          ...config,
          targetMachineId: "missing-executor",
        }))?.status,
      ).toBe(400)
      expect((yield* call("configure", config))?.status).toBe(200)
      const message = {
        workspaceId: "workspace",
        connectionId: "discord",
        actorId: "owner",
        threadId: "thread",
        messageId: "message",
        text: "Explicit instruction",
        attachments: ["image-1", "file-2"],
      }
      expect((yield* call("ingest", message, "other"))?.status).toBe(403)
      expect(
        (yield* call(
          "ingest",
          { ...message, actorId: "stranger" },
          "connector",
        ))?.status,
      ).toBe(403)
      expect(
        (yield* call("ingest", { ...message, model: "admin" }, "connector"))
          ?.status,
      ).toBe(400)
      const first = yield* call("ingest", message, "connector")
      expect(first?.status).toBe(200)
      const replay = yield* call("ingest", message, "connector")
      expect(replay?.status).toBe(200)
      expect(yield* Effect.promise(() => replay!.json())).toEqual(
        yield* Effect.promise(() => first!.json()),
      )
      expect(
        (yield* call("ingest", { ...message, text: "changed" }, "connector"))
          ?.status,
      ).toBe(409)
      yield* machines.connect(
        executorId,
        P.ConnectInput.make({
          machineId: executorId,
          incarnationId: P.IncarnationId.make("executor-process"),
          protocolVersion: 1,
        }),
      )
      expect(
        (yield* (yield* Execution).listWork(machineId, {
          incarnationId: P.IncarnationId.make("process"),
          after: null,
          limit: 10,
        })).requests,
      ).toHaveLength(0)
      const work = yield* (yield* Execution).listWork(executorId, {
        incarnationId: P.IncarnationId.make("executor-process"),
        after: null,
        limit: 10,
      })
      expect(work.requests).toHaveLength(1)
      expect(work.requests[0]?.payload).toMatchObject({
        metadata: {
          _tag: "ChatSource",
          version: 1,
          connection: "discord",
          platform: "discord",
          threadId: "thread",
          messageId: "message",
          actorId: "owner",
          attachments: ["image-1", "file-2"],
        },
      })
      const execution = yield* Execution
      const initial = work.requests[0]
      if (initial === undefined)
        return yield* Effect.die("Missing admitted request")
      const claim = yield* execution.claim(executorId, {
        requestKey: initial.requestKey,
        incarnationId: P.IncarnationId.make("executor-process"),
        operationId: P.OperationId.make("claim-first"),
      })
      if (claim._tag !== "Granted")
        return yield* Effect.die("Missing granted attempt")
      const followup = {
        ...message,
        messageId: "followup",
        attachments: ["steer-image"],
      }
      const [steerResponse, concurrentSteerResponse] = yield* Effect.all(
        [
          call("ingest", followup, "connector"),
          call("ingest", followup, "connector"),
        ],
        { concurrency: "unbounded" },
      )
      if (steerResponse === undefined)
        return yield* Effect.die("Missing steering response")
      expect(steerResponse.status).toBe(200)
      const steered = yield* Schema.decodeUnknownEffect(Receipt)(
        yield* Effect.promise(() => steerResponse.json()),
      )
      if (concurrentSteerResponse === undefined)
        return yield* Effect.die("Missing concurrent response")
      expect(concurrentSteerResponse.status).toBe(200)
      expect(
        yield* Schema.decodeUnknownEffect(Receipt)(
          yield* Effect.promise(() => concurrentSteerResponse.json()),
        ),
      ).toEqual(steered)
      expect(steered._tag).toBe("Steered")
      if (steered._tag === "Steered") {
        expect(steered.control.execution).toEqual(claim.execution)
        expect(steered.control.control).toMatchObject({
          _tag: "Steer",
          metadata: {
            _tag: "ChatSource",
            version: 1,
            actorId: "owner",
            threadId: "thread",
            connection: "discord",
            platform: "discord",
            attachments: ["steer-image"],
            messageId: "followup",
          },
        })
      }
      const admission = yield* Admission
      const bareInput = {
        connector: {
          workspaceId: "workspace",
          connectionId: "discord",
          connectorId: machineId,
          actorId: "owner",
        },
        sessionId: initial.sessionId,
        machineId: executorId,
        requestKey: P.RequestKey.make("bare-message"),
        turnId: P.TurnId.make("bare-turn"),
        payload: P.RequestPayload.cases.Message.make({
          text: "No attachments",
          source: "fixture",
        }),
      }
      const bareReceipt = yield* admission.receive(bareInput)
      expect(bareReceipt._tag).toBe("Steered")
      expect(
        yield* Effect.result(
          admission.receive({
            ...bareInput,
            requestKey: P.RequestKey.make("plugin-refused"),
            payload: P.RequestPayload.cases.Plugin.make({
              plugin: "untrusted",
              input: null,
            }),
          }),
        ),
      ).toMatchObject({ _tag: "Failure", failure: { reason: "InvalidInput" } })
      yield* execution.complete(executorId, {
        execution: claim.execution,
        operationId: P.OperationId.make("finish-first"),
        outcome: { _tag: "Succeeded", result: null },
        checkpoint: { firstSequence: 0, events: [] },
      })
      const duplicate = yield* call("ingest", followup, "connector")
      if (duplicate === undefined)
        return yield* Effect.die("Missing replay response")
      expect(
        yield* Schema.decodeUnknownEffect(Receipt)(
          yield* Effect.promise(() => duplicate.json()),
        ),
      ).toEqual(steered)
      expect(
        (yield* execution.listWork(executorId, {
          incarnationId: P.IncarnationId.make("executor-process"),
          after: null,
          limit: 10,
        })).requests,
      ).toHaveLength(0)
      const reset = yield* call(
        "ingest",
        {
          ...message,
          messageId: "reset-command",
          text: "",
          command: "reset",
          attachments: [],
        },
        "connector",
      )
      if (reset === undefined)
        return yield* Effect.die("Missing reset response")
      expect(reset.status).toBe(200)
      const resetReceipt = yield* Schema.decodeUnknownEffect(Receipt)(
        yield* Effect.promise(() => reset.json()),
      )
      expect(resetReceipt._tag).toBe("Reset")
      const afterReset = yield* call(
        "ingest",
        { ...message, messageId: "after-reset" },
        "connector",
      )
      if (afterReset === undefined)
        return yield* Effect.die("Missing successor response")
      const afterResetReceipt = yield* Schema.decodeUnknownEffect(Receipt)(
        yield* Effect.promise(() => afterReset.json()),
      )
      expect(afterResetReceipt._tag).toBe("Admitted")
      if (afterResetReceipt._tag !== "Admitted")
        return yield* Effect.die("Missing successor admission")
      if (resetReceipt._tag === "Reset")
        expect(afterResetReceipt.request.sessionId).toBe(
          resetReceipt.session.sessionId,
        )
      expect(
        (yield* call(
          "ingest",
          {
            ...message,
            messageId: "stop-command",
            text: "",
            command: "stop",
            attachments: [],
          },
          "connector",
        ))?.status,
      ).toBe(200)
      expect(
        (yield* execution.listWork(executorId, {
          incarnationId: P.IncarnationId.make("executor-process"),
          after: null,
          limit: 10,
        })).requests,
      ).toHaveLength(0)
      const retained = yield* call("configure", {
        ...config,
        targetMachineId: undefined,
        expectedRevision: 1,
      })
      expect(retained?.status).toBe(200)
      if (retained === undefined)
        return yield* Effect.die("Missing policy update response")
      expect(yield* Effect.promise(() => retained.json())).toMatchObject({
        targetMachineId: executorId,
      })
      expect(
        (yield* call("configure", {
          ...config,
          targetMachineId: machineId,
          expectedRevision: 2,
        }))?.status,
      ).toBe(200)
      expect(
        (yield* call(
          "ingest",
          { ...message, messageId: "existing-thread" },
          "connector",
        ))?.status,
      ).toBe(200)
      expect(
        (yield* call(
          "ingest",
          { ...message, threadId: "new-thread", messageId: "new-thread" },
          "connector",
        ))?.status,
      ).toBe(200)
      expect(
        (yield* execution.listWork(executorId, {
          incarnationId: P.IncarnationId.make("executor-process"),
          after: null,
          limit: 10,
        })).requests.map((request) => request.sessionId),
      ).toEqual([afterResetReceipt.request.sessionId])
      const connectorWork = yield* execution.listWork(machineId, {
        incarnationId: P.IncarnationId.make("process"),
        after: null,
        limit: 10,
      })
      expect(connectorWork.requests).toHaveLength(1)
      expect(connectorWork.requests[0]?.sessionId).not.toBe(initial.sessionId)
      const mention = {
        ...message,
        threadId: "previously-unseen-channel",
        messageId: "mention-first",
        command: "mention",
        threadKind: "channel",
        text: "",
        attachments: [],
      }
      const mentions = yield* Effect.all(
        [
          call("ingest", mention, "connector"),
          call("ingest", mention, "connector"),
        ],
        { concurrency: "unbounded" },
      )
      const receipts = []
      for (const response of mentions) {
        expect(response?.status).toBe(200)
        if (response === undefined)
          return yield* Effect.die("Missing mention receipt")
        receipts.push(
          yield* Schema.decodeUnknownEffect(Receipt)(
            yield* Effect.promise(() => response.json()),
          ),
        )
      }
      expect(receipts[0]).toEqual(receipts[1])
      expect(receipts[0]).toMatchObject({
        _tag: "Admitted",
        request: {
          payload: {
            command: "mention",
            mention: { known: false, kind: "channel" },
          },
        },
      })
      const retry = yield* call("ingest", mention, "connector")
      expect(retry?.status).toBe(200)
      expect(yield* Effect.promise(() => retry!.json())).toEqual(receipts[0])
      const later = yield* call(
        "ingest",
        { ...mention, messageId: "mention-later" },
        "connector",
      )
      expect(later?.status).toBe(200)
      expect(yield* Effect.promise(() => later!.json())).toMatchObject({
        _tag: "Admitted",
        request: { payload: { mention: { known: true } } },
      })
      expect(
        (yield* call("configure", {
          ...config,
          actorIds: [],
          expectedRevision: 3,
        }))?.status,
      ).toBe(200)
      expect(
        (yield* call("ingest", { ...message, messageId: "later" }, "connector"))
          ?.status,
      ).toBe(403)
    }).pipe(
      Effect.provide(
        Connections.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              ConnectionStore.layer,
              layerD1,
              authentication,
              pairing,
              AdmissionD1.layer,
            ),
          ),
        ),
      ),
      Effect.provideService(D1Binding, env.DB),
      Effect.provideService(ExecutionRuntime, {
        now: Effect.succeed(1000),
        nextAttemptId: Effect.succeed(P.AttemptId.make("attempt")),
      }),
    ),
  )
})

it("rejects a connector ownership change between intake authorization and the session or receipt commit", async () => {
  let beforeCommit: (() => Promise<void>) | undefined
  const binding: D1Database = {
    prepare: (text) => env.DB.prepare(text),
    batch: async <T>(queries: D1PreparedStatement[]) => {
      const interrupt = beforeCommit
      beforeCommit = undefined
      await interrupt?.()
      return env.DB.batch<T>(queries)
    },
    exec: (text) => env.DB.exec(text),
    withSession: (constraint) => env.DB.withSession(constraint),
    dump: () => env.DB.dump(),
  }
  await Effect.runPromise(
    Effect.gen(function* () {
      const machines = yield* Machines
      const connections = yield* Connections.Connections
      for (const id of [machineId, executorId])
        yield* machines.register({
          machineId: id,
          name: id,
          capabilities: [],
          credentialHash: "fixture",
        })
      yield* connections.configure({
        workspaceId: "workspace",
        connectionId: "discord",
        connectorId: machineId,
        targetMachineId: executorId,
        actorIds: ["owner"],
        expectedRevision: 0,
      })
      const message = {
        workspaceId: "workspace",
        connectionId: "discord",
        actorId: "owner",
        threadId: "existing",
        messageId: "first",
        text: "Retain the original message",
      }
      const owner = { workspaceId: "workspace", connectorId: machineId }
      const first = yield* connections.ingest(owner, message)
      expect(first._tag).toBe("Admitted")
      for (const threadId of ["existing", "unseen"]) {
        yield* Effect.promise(() =>
          drizzle(env.DB)
            .update(connectionOwners)
            .set({ ownershipGeneration: 1 }),
        )
        beforeCommit = async () => {
          await drizzle(env.DB)
            .update(connectionOwners)
            .set({ ownershipGeneration: 2 })
        }
        const result = yield* connections
          .ingest(owner, {
            ...message,
            threadId,
            messageId: `stale-${threadId}`,
          })
          .pipe(Effect.result)
        expect(beforeCommit).toBeUndefined()
        expect(result._tag).toBe("Failure")
        expect(
          yield* Effect.promise(() =>
            env.DB.prepare(
              "SELECT COUNT(*) AS count FROM connection_receipts",
            ).first("count"),
          ),
        ).toBe(1)
        expect(
          yield* Effect.promise(() =>
            env.DB.prepare(
              "SELECT COUNT(*) AS count FROM execution_sessions",
            ).first("count"),
          ),
        ).toBe(1)
      }
    }).pipe(
      Effect.provide(
        Connections.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(ConnectionStore.layer, layerD1, AdmissionD1.layer),
          ),
        ),
      ),
      Effect.provideService(D1Binding, binding),
      Effect.provideService(ExecutionRuntime, {
        now: Effect.succeed(1000),
        nextAttemptId: Effect.succeed(P.AttemptId.make("attempt")),
      }),
    ),
  )
})

it("fences handover against delivery reservations and concurrent revocation without losing an uncertain result", async () => {
  let beforeCommit: (() => Promise<void>) | undefined
  let loseResponse = false
  const binding: D1Database = {
    prepare: (text) => env.DB.prepare(text),
    batch: async <T>(queries: D1PreparedStatement[]) => {
      const interrupt = beforeCommit
      beforeCommit = undefined
      await interrupt?.()
      const result = await env.DB.batch<T>(queries)
      if (loseResponse) {
        loseResponse = false
        throw new Error("Lost committed transfer response")
      }
      return result
    },
    exec: (text) => env.DB.exec(text),
    withSession: (constraint) => env.DB.withSession(constraint),
    dump: () => env.DB.dump(),
  }
  await Effect.runPromise(
    Effect.gen(function* () {
      const machines = yield* Machines
      const connections = yield* Connections.Connections
      const execution = yield* Execution
      const chat = yield* Chat.ChatOperations
      const replacement = P.MachineId.make("replacement")
      const incarnationId = P.IncarnationId.make("process")
      for (const id of [machineId, executorId, replacement]) {
        yield* machines.register({
          machineId: id,
          name: id,
          capabilities: [],
          credentialHash: "fixture",
        })
        yield* machines.connect(id, {
          machineId: id,
          incarnationId,
          protocolVersion: 1,
        })
      }
      const config = {
        workspaceId: "workspace",
        connectionId: "discord",
        connectorId: machineId,
        targetMachineId: executorId,
        producerMachineIds: [executorId],
        actorIds: ["owner"],
        expectedRevision: 0,
      }
      yield* connections.configure(config)
      const owner = { workspaceId: "workspace", connectorId: machineId }
      const incoming = {
        workspaceId: "workspace",
        connectionId: "discord",
        threadId: "thread",
        actorId: "owner",
        messageId: "source",
        text: "Send a reply",
      }
      const admitted = yield* connections.ingest(owner, incoming)
      if (admitted._tag !== "Admitted")
        return yield* Effect.die("Expected admitted work")
      const claimed = yield* execution.claim(executorId, {
        requestKey: admitted.request.requestKey,
        incarnationId,
        operationId: P.OperationId.make("claim"),
      })
      if (claimed._tag !== "Granted")
        return yield* Effect.die("Expected running execution")
      yield* chat.enqueue(executorId, {
        version: 1,
        id: "reply",
        execution: claimed.execution,
        target: {
          workspaceId: "workspace",
          connectionId: "discord",
          threadId: "thread",
          actorId: "owner",
        },
        operation: { _tag: "post", markdown: "Keep this exact reply" },
      })
      const transfer = {
        workspaceId: "workspace",
        connectionId: "discord",
        operationId: "transfer",
        expectedConnectorId: machineId,
        expectedOwnershipGeneration: 1,
        expectedPolicyRevision: 1,
        connectorId: replacement,
        previousConnectorStopped: true as const,
      }
      const address = {
        workspaceId: "workspace",
        connectionId: "discord",
        id: "reply",
      }
      beforeCommit = async () => {
        expect(
          await Effect.runPromise(
            chat.reserve(owner, {
              ...address,
              expectedRevision: 1,
              reservationId: "sending",
            }),
          ),
        ).toMatchObject({ _tag: "Granted" })
      }
      expect(
        yield* connections.transfer(transfer).pipe(Effect.result),
      ).toMatchObject({
        _tag: "Failure",
        failure: { reason: "conflict" },
      })
      expect(beforeCommit).toBeUndefined()
      yield* chat.complete(owner, {
        ...address,
        reservationId: "sending",
        result: { _tag: "Unknown" },
      })
      for (const mutation of [
        "UPDATE connection_policies SET producer_machine_ids = '[]'",
        "UPDATE execution_machines SET revoked = 1 WHERE machine_id = 'executor'",
        "UPDATE execution_machines SET revoked = 1 WHERE machine_id = 'replacement'",
      ]) {
        beforeCommit = async () => {
          await env.DB.prepare(mutation).run()
        }
        expect(
          yield* connections.transfer(transfer).pipe(Effect.result),
        ).toMatchObject({
          _tag: "Failure",
          failure: { reason: "conflict" },
        })
        expect(beforeCommit).toBeUndefined()
        yield* Effect.promise(async () => {
          await env.DB.prepare(
            "UPDATE connection_policies SET producer_machine_ids = '[\"executor\"]'",
          ).run()
          await env.DB.prepare(
            "UPDATE execution_machines SET revoked = 0",
          ).run()
        })
      }
      expect(
        yield* Effect.promise(() =>
          env.DB.prepare(
            "SELECT COUNT(*) AS count FROM connection_transfers",
          ).first("count"),
        ),
      ).toBe(0)
      loseResponse = true
      expect(
        (yield* connections.transfer(transfer).pipe(Effect.result))._tag,
      ).toBe("Failure")
      expect(yield* connections.transfer(transfer)).toMatchObject({
        connectorId: replacement,
        ownershipGeneration: 2,
      })
      expect(
        yield* chat.get(executorId, {
          workspaceId: "workspace",
          id: "reply",
          execution: claimed.execution,
        }),
      ).toMatchObject({
        phase: "Unknown",
        result: { _tag: "Unknown" },
        request: { operation: { markdown: "Keep this exact reply" } },
      })
      expect(
        yield* chat.deliveries(
          { ...owner, connectorId: replacement, ownershipGeneration: 2 },
          {
            workspaceId: "workspace",
            connectionId: "discord",
            phase: "Pending",
            limit: 10,
          },
        ),
      ).toEqual({ items: [], next: null })
      expect(
        yield* connections.policy({
          ...owner,
          connectorId: replacement,
          ownershipGeneration: 2,
          connectionId: "discord",
        }),
      ).toMatchObject({
        targetMachineId: executorId,
        producerMachineIds: [executorId],
        actorIds: ["owner"],
        revision: 1,
      })
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Connections.layer,
          Chat.layer.pipe(Layer.provide(ChatMediaStorage.unavailable)),
        ).pipe(
          Layer.provideMerge(
            Layer.mergeAll(ConnectionStore.layer, layerD1, AdmissionD1.layer),
          ),
        ),
      ),
      Effect.provideService(D1Binding, binding),
      Effect.provideService(ExecutionRuntime, {
        now: Effect.succeed(1000),
        nextAttemptId: Effect.succeed(P.AttemptId.make("attempt")),
      }),
    ),
  )
})

it("durably queues status and messages without steering, atomically completes one immutable notice, and suppresses revoked or cancelled responses", async () => {
  let beforeCommit: (() => Promise<void>) | undefined
  let beforeAuthorize: (() => Promise<void>) | undefined
  let loseResponse = false
  let attempt = 0
  const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>()
  const binding: D1Database = {
    prepare: (text) => {
      const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
        const proxy = new Proxy(statement, {
          get: (statement, key) => {
            if (key === "bind")
              return (...values: unknown[]) => wrap(statement.bind(...values))
            if (
              key === "all" &&
              text.includes("execution_attempts a JOIN execution_machines")
            )
              return async () => {
                const interrupt = beforeAuthorize
                beforeAuthorize = undefined
                await interrupt?.()
                return statement.all()
              }
            const value = Reflect.get(statement, key, statement)
            return typeof value === "function" ? value.bind(statement) : value
          },
        })
        originals.set(proxy, statement)
        return proxy
      }
      return wrap(env.DB.prepare(text))
    },
    batch: async <T>(queries: D1PreparedStatement[]) => {
      const interrupt = beforeCommit
      beforeCommit = undefined
      await interrupt?.()
      const result = await env.DB.batch<T>(
        queries.map((query) => originals.get(query) ?? query),
      )
      if (loseResponse) {
        loseResponse = false
        throw new Error("Lost committed completion response")
      }
      return result
    },
    exec: (text) => env.DB.exec(text),
    withSession: (constraint) => env.DB.withSession(constraint),
    dump: () => env.DB.dump(),
  }
  await Effect.runPromise(
    Effect.gen(function* () {
      const machines = yield* Machines
      const execution = yield* Execution
      const sessions = yield* Sessions
      const connections = yield* Connections.Connections
      const notices = yield* Notices.Notices
      const db = drizzle(env.DB)
      const incarnationId = P.IncarnationId.make("status-process")
      for (const id of [machineId, executorId]) {
        yield* machines.register({
          machineId: id,
          name: id,
          capabilities: [],
          credentialHash: "fixture",
        })
        yield* machines.connect(id, {
          machineId: id,
          incarnationId,
          protocolVersion: 1,
        })
      }
      const config = {
        workspaceId: "workspace",
        connectionId: "discord",
        connectorId: machineId,
        targetMachineId: executorId,
        producerMachineIds: [executorId],
        actorIds: ["owner", "second"],
        expectedRevision: 0,
      }
      yield* connections.configure(config)
      const owner = { workspaceId: "workspace", connectorId: machineId }
      const incoming = {
        workspaceId: "workspace",
        connectionId: "discord",
        threadId: "status-thread",
        actorId: "owner",
        messageId: "interaction/status",
        text: "",
        command: "status",
        attachments: [],
      } as const
      const handler = yield* makeConnectionsHandler
      const call = Effect.fnUntraced(function* (body: unknown) {
        const response = yield* handler(
          new Request("https://chad.example/api/connections/ingest", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${machineToken}`,
              "x-chad-machine-id": machineId,
            },
            body: JSON.stringify(body),
          }),
        )
        if (response === undefined)
          return yield* Effect.die("Missing ingress response")
        return {
          status: response.status,
          value: yield* Effect.promise(() => response.json()),
        }
      })
      const ingest = Effect.fnUntraced(function* (body: unknown) {
        const response = yield* call(body)
        expect(response.status).toBe(200)
        return yield* Schema.decodeUnknownEffect(Receipt)(response.value)
      })
      const admit = Effect.fnUntraced(function* (body: unknown) {
        const receipt = yield* ingest(body)
        if (receipt._tag !== "Admitted")
          return yield* Effect.die("Expected queued work")
        return receipt.request
      })
      const claim = Effect.fnUntraced(function* (request: P.WorkRequest) {
        const result = yield* execution.claim(executorId, {
          requestKey: request.requestKey,
          incarnationId,
          operationId: P.OperationId.make(`claim-${request.requestKey}`),
        })
        if (result._tag !== "Granted")
          return yield* Effect.die("Expected execution grant")
        return result.execution
      })
      const completion = (
        ref: P.ExecutionRef,
        summary = "Status is healthy",
      ): P.CompleteInput => ({
        execution: ref,
        operationId: P.OperationId.make(`finish-${ref.requestKey}`),
        outcome: { _tag: "Succeeded", result: { summary } },
        checkpoint: { firstSequence: 0, events: [] },
      })
      const work = () =>
        execution.listWork(executorId, {
          incarnationId,
          after: null,
          limit: 100,
        })
      const pending = () =>
        notices.deliveries(owner, {
          connectionId: "discord",
          phase: "Pending",
          limit: 50,
        })
      const message = {
        ...incoming,
        messageId: "message",
        command: undefined,
        text: "Do actual model work",
      }
      const model = yield* admit(message)
      const modelRef = yield* claim(model)
      const status = yield* admit(incoming)
      expect(status.payload).toEqual({
        _tag: "Command",
        command: "status",
        target: {
          workspaceId: "workspace",
          connectionId: "discord",
          threadId: incoming.threadId,
          actorId: "owner",
          eventId: incoming.messageId,
        },
      })
      expect(yield* ingest(incoming)).toEqual({
        _tag: "Admitted",
        request: status,
      })
      for (const changed of [
        { actorId: "second" },
        { threadId: "other-thread" },
        { command: "stop" },
        { command: undefined, text: "changed kind" },
      ])
        expect((yield* call({ ...incoming, ...changed })).status).toBe(409)
      for (const changed of [
        { text: "never persist this" },
        { attachments: ["attachment"] },
        { payload: status.payload },
      ])
        expect((yield* call({ ...incoming, ...changed })).status).toBe(400)
      expect(
        (yield* execution.listControls(executorId, {
          execution: modelRef,
          after: null,
          limit: 100,
        })).controls,
      ).toHaveLength(0)
      for (const requestKey of [
        status.requestKey,
        P.RequestKey.make("forged-command"),
      ]) {
        expect(
          yield* sessions.admit({ ...status, requestKey }).pipe(Effect.result),
        ).toMatchObject({ _tag: "Failure", failure: { reason: "Forbidden" } })
      }
      yield* execution.complete(executorId, completion(modelRef))
      const statusRef = yield* claim(status)
      const snapshot = yield* execution.snapshot(executorId, statusRef)
      expect(snapshot.prompt).toBe("")
      expect(snapshot.payload).toEqual(status.payload)
      if (status.payload._tag !== "Command")
        return yield* Effect.die("Expected trusted status payload")
      const receive = {
        connector: {
          ...owner,
          connectionId: "discord",
          actorId: "owner",
          threadId: incoming.threadId,
          eventId: "interaction/stale-tenure",
        },
        sessionId: status.sessionId,
        machineId: executorId,
        requestKey: P.RequestKey.make("stale-command-tenure"),
        turnId: P.TurnId.make("stale-command-turn"),
        command: "status" as const,
        payload: {
          ...status.payload,
          target: {
            ...status.payload.target,
            eventId: "interaction/stale-tenure",
          },
        },
      }
      const admission = yield* Admission
      expect(
        yield* admission
          .receive({
            ...receive,
            connector: { ...receive.connector, actorId: "second" },
          })
          .pipe(Effect.result),
      ).toMatchObject({ _tag: "Failure", failure: { reason: "InvalidInput" } })
      beforeCommit = async () => {
        await db.update(connectionOwners).set({ ownershipGeneration: 2 })
      }
      expect((yield* admission.receive(receive).pipe(Effect.result))._tag).toBe(
        "Failure",
      )
      expect(beforeCommit).toBeUndefined()
      yield* Effect.promise(() =>
        db.update(connectionOwners).set({ ownershipGeneration: 1 }),
      )
      expect(
        yield* Effect.promise(() =>
          env.DB.prepare(
            "SELECT COUNT(*) AS count FROM connection_receipts WHERE request_key = ?",
          )
            .bind(receive.requestKey)
            .first("count"),
        ),
      ).toBe(0)
      const followup = yield* admit({
        ...message,
        messageId: "after-status-start",
      })
      expect(
        yield* Effect.promise(() =>
          env.DB.prepare(
            "SELECT state FROM execution_requests WHERE request_key = ?",
          )
            .bind(followup.requestKey)
            .first("state"),
        ),
      ).toBe("Pending")
      expect(
        (yield* execution.listControls(executorId, {
          execution: statusRef,
          after: null,
          limit: 100,
        })).controls,
      ).toHaveLength(0)
      expect(
        yield* execution
          .checkpoint(executorId, {
            execution: statusRef,
            operationId: P.OperationId.make("command-history-denied"),
            firstSequence: 0,
            events: [
              {
                _tag: "History",
                message: {
                  role: "assistant",
                  content: "must not enter history",
                },
              },
            ],
          })
          .pipe(Effect.result),
      ).toMatchObject({ _tag: "Failure", failure: { reason: "InvalidInput" } })
      // Includes the full inclusive UTF-8 response limit, not just ASCII output.
      const summary = "界".repeat(5461) + "a"
      const finish = completion(statusRef, summary)
      loseResponse = true
      expect(
        (yield* execution.complete(executorId, finish).pipe(Effect.result))
          ._tag,
      ).toBe("Failure")
      expect((yield* pending()).items).toHaveLength(1)
      yield* execution.complete(executorId, finish)
      const notice = (yield* pending()).items[0]
      if (notice === undefined)
        return yield* Effect.die("Missing committed status notice")
      expect(notice).toMatchObject({
        text: summary,
        event: {
          plugin: "chad-command",
          eventId: status.requestKey,
          actorId: "owner",
        },
        target: { connectionId: "discord", threadId: "discord:status-thread" },
        delivery: { _tag: "Pending" },
      })
      expect(
        yield* notices
          .announce(
            {
              _tag: "Producer",
              workspaceId: "workspace",
              machineId: executorId,
            },
            {
              plugin: "chad-command",
              eventId: status.requestKey,
              text: "forged response",
              target: {
                connectionId: "discord",
                threadId: incoming.threadId,
                actorId: "owner",
              },
            },
          )
          .pipe(Effect.result),
      ).toMatchObject({ _tag: "Failure", failure: { reason: "forbidden" } })
      const address = {
        scope: notice.scope,
        key: notice.key,
        connectionId: "discord",
      }
      expect(
        yield* notices.clear(owner, address).pipe(Effect.result),
      ).toMatchObject({ _tag: "Failure", failure: { reason: "conflict" } })
      expect(
        yield* notices
          .recordIntent(owner, {
            scope: notice.scope,
            key: notice.key,
            text: "changed",
            target: notice.target,
            mode: "Raise",
          })
          .pipe(Effect.result),
      ).toMatchObject({ _tag: "Failure", failure: { reason: "conflict" } })
      const reservation = {
        ...address,
        generation: 1,
        expectedRevision: 1,
        reservationId: "status-send",
      }
      expect((yield* notices.reserve(owner, reservation))._tag).toBe("Granted")
      yield* notices.acknowledge(owner, {
        ...address,
        generation: 1,
        reservationId: "status-send",
        result: "Unknown",
      })
      yield* execution.complete(executorId, finish)
      expect((yield* pending()).items).toHaveLength(0)
      expect((yield* notices.reserve(owner, reservation))._tag).toBe(
        "AlreadyObserved",
      )
      expect(
        (yield* execution.snapshot(executorId, statusRef)).history,
      ).toEqual([])
      expect(
        yield* Effect.promise(() =>
          env.DB.prepare(
            "SELECT COUNT(*) AS count FROM execution_turn_details WHERE request_key = ?",
          )
            .bind(status.requestKey)
            .first("count"),
        ),
      ).toBe(0)
      expect(
        (yield* work()).requests.map((request) => request.requestKey),
      ).toContain(followup.requestKey)
      const messageRef = yield* claim(followup)
      yield* execution.complete(executorId, completion(messageRef))

      // Each revocation happens after completion's reads, immediately before
      // the real D1 batch, so only the write predicate can suppress output.
      for (const reason of ["actor", "producer", "stop", "reset"] as const) {
        const request = yield* admit({
          ...incoming,
          messageId: `interaction/${reason}`,
        })
        const ref = yield* claim(request)
        const queued = yield* admit({
          ...incoming,
          messageId: `interaction/pending-${reason}`,
        })
        if (reason === "actor" || reason === "producer") {
          beforeCommit = async () => {
            await db
              .update(connectionPolicies)
              .set(
                reason === "actor"
                  ? { actorIds: "[]" }
                  : { producerMachineIds: "[]" },
              )
          }
        } else {
          yield* ingest({
            ...incoming,
            messageId: `${reason}-command`,
            command: reason,
          })
          expect(
            yield* Effect.promise(() =>
              env.DB.prepare(
                "SELECT state FROM execution_requests WHERE request_key = ?",
              )
                .bind(queued.requestKey)
                .first("state"),
            ),
          ).toBe("Cancelled")
        }
        yield* execution.complete(executorId, completion(ref))
        expect(beforeCommit).toBeUndefined()
        expect((yield* execution.getAttempt(executorId, ref)).state).toBe(
          "Finished",
        )
        expect((yield* pending()).items).toHaveLength(0)
        yield* Effect.promise(() =>
          db.update(connectionPolicies).set({
            actorIds: JSON.stringify(config.actorIds),
            producerMachineIds: JSON.stringify(config.producerMachineIds),
          }),
        )
        // Stop clears the extra pending command from revocation cases too.
        yield* ingest({
          ...incoming,
          messageId: `cleanup-${reason}`,
          command: "stop",
        })
      }
      // An accepted request survives ownership replacement and exact replay.
      yield* Effect.promise(() =>
        db.update(connectionOwners).set({ ownershipGeneration: 2 }),
      )
      expect(
        yield* connections.ingest(
          { ...owner, ownershipGeneration: 2 },
          incoming,
        ),
      ).toEqual({ _tag: "Admitted", request: status })
      expect(
        yield* connections.ingest(owner, incoming).pipe(Effect.result),
      ).toMatchObject({ _tag: "Failure", failure: { reason: "forbidden" } })
      yield* Effect.promise(() =>
        db.update(connectionOwners).set({ ownershipGeneration: 1 }),
      )
      const current = yield* admit({
        ...incoming,
        messageId: "interaction/anchor",
      })
      yield* Effect.promise(() =>
        db.insert(commandClaims).values({
          workspaceId: "workspace",
          connectionId: "discord",
          eventId: "interaction/legacy",
          machineId,
          threadId: incoming.threadId,
          actorId: "owner",
          command: "status",
        }),
      )
      expect(
        yield* ingest({ ...incoming, messageId: "interaction/legacy" }),
      ).toMatchObject({ _tag: "Imported", disposition: "CommandConsumed" })
      expect(
        (yield* call({
          ...incoming,
          messageId: "interaction/legacy",
          actorId: "second",
        })).status,
      ).toBe(409)
      expect(
        (yield* call({ ...message, messageId: "interaction/legacy" })).status,
      ).toBe(409)
      yield* Effect.promise(() =>
        db.insert(sourceReceipts).values({
          workspaceId: "workspace",
          kind: "commands",
          sourceKey: "interaction/imported",
          importId: "import",
          planDigest: "digest",
          sessionId: current.sessionId,
          turnId: null,
          value: JSON.stringify({
            event_key: "interaction/imported",
            thread: "discord:status-thread",
            ran_at: 1,
          }),
        }),
      )
      expect(
        yield* ingest({ ...incoming, messageId: "interaction/imported" }),
      ).toMatchObject({ _tag: "Imported", disposition: "CommandConsumed" })
      expect(
        (yield* call({
          ...incoming,
          messageId: "interaction/imported",
          actorId: "second",
        })).status,
      ).toBe(409)
      expect(
        (yield* call({ ...message, messageId: "interaction/imported" })).status,
      ).toBe(409)
      expect((yield* work()).requests).toEqual([current])
      const anchor = yield* claim(current)
      yield* execution.complete(executorId, {
        ...completion(anchor),
        outcome: { _tag: "Stopped", reason: "Fixture finished" },
      })
      const commands = yield* Commands.Commands
      for (const text of ["on", "off", ""]) {
        const input = {
          ...incoming,
          messageId: `interaction/safe-${text}`,
          command: "safe",
          text,
        }
        const safe = yield* admit(input)
        expect(safe.payload).toMatchObject({ _tag: "Command", command: "safe" })
        if (text === "") expect(safe.payload).not.toHaveProperty("to")
        else expect(safe.payload).toHaveProperty("to", text)
        expect(yield* ingest(input)).toEqual({
          _tag: "Admitted",
          request: safe,
        })
        expect((yield* call({ ...input, text: "invalid" })).status).toBe(400)
        expect((yield* call({ ...input, attachments: ["file"] })).status).toBe(
          400,
        )
        const ref = yield* claim(safe)
        yield* commands.authorize(executorId, { execution: ref })
        for (const execution of [
          { ...ref, turnId: P.TurnId.make("different") },
          { ...ref, attemptId: P.AttemptId.make("different") },
          { ...ref, sessionId: P.SessionId.make("different") },
        ])
          expect(
            (yield* commands
              .authorize(executorId, { execution })
              .pipe(Effect.result))._tag,
          ).toBe("Failure")
        expect(
          (yield* commands
            .authorize(machineId, { execution: ref })
            .pipe(Effect.result))._tag,
        ).toBe("Failure")
        for (const reason of ["actor", "producer"]) {
          beforeAuthorize = async () => {
            await db
              .update(connectionPolicies)
              .set(
                reason === "actor"
                  ? { actorIds: "[]" }
                  : { producerMachineIds: "[]" },
              )
          }
          expect(
            yield* commands
              .authorize(executorId, { execution: ref })
              .pipe(Effect.result),
          ).toMatchObject({ _tag: "Failure", failure: { reason: "Forbidden" } })
          expect(beforeAuthorize).toBeUndefined()
          yield* Effect.promise(() =>
            db.update(connectionPolicies).set({
              actorIds: JSON.stringify(config.actorIds),
              producerMachineIds: JSON.stringify(config.producerMachineIds),
            }),
          )
        }
        if (text === "off") {
          yield* ingest({
            ...incoming,
            messageId: "stop-safe",
            command: "stop",
          })
          expect(
            yield* commands
              .authorize(executorId, { execution: ref })
              .pipe(Effect.result),
          ).toMatchObject({ _tag: "Failure", failure: { reason: "Forbidden" } })
        }
        yield* execution.complete(
          executorId,
          completion(ref, `safe result ${text || "query"}`),
        )
        expect(
          (yield* commands
            .authorize(executorId, { execution: ref })
            .pipe(Effect.result))._tag,
        ).toBe("Failure")
      }
      expect(
        (yield* pending()).items.map((notice) => notice.text).sort(),
      ).toEqual(["safe result on", "safe result query"])
      for (const [index, model] of [
        {},
        { main: "openai/next", subagent: null, fast: false },
        { summarizer: "openai/summary", fast: true },
      ].entries()) {
        const input = {
          ...incoming,
          messageId: `interaction/model-${index}`,
          command: "model",
          model,
        }
        const request = yield* admit(input)
        expect(request.payload).toMatchObject({
          _tag: "Command",
          command: "model",
          model,
        })
        expect(yield* ingest(input)).toEqual({ _tag: "Admitted", request })
        expect(
          (yield* call({ ...input, model: { main: "openai/different" } }))
            .status,
        ).toBe(409)
        for (const invalid of [
          { ...input, text: "never upload command text" },
          { ...input, attachments: ["file"] },
          { ...input, model: { fast: "on" } },
          { ...input, model: { main: "x".repeat(257) } },
          { ...input, command: "status" },
        ])
          expect((yield* call(invalid)).status).toBe(400)
        const ref = yield* claim(request)
        yield* commands.authorize(executorId, { execution: ref })
        yield* execution.complete(
          executorId,
          completion(ref, `model result ${index}`),
        )
        expect(
          (yield* commands
            .authorize(executorId, { execution: ref })
            .pipe(Effect.result))._tag,
        ).toBe("Failure")
      }
      expect(
        (yield* pending()).items.map((notice) => notice.text).sort(),
      ).toEqual([
        "model result 0",
        "model result 1",
        "model result 2",
        "safe result on",
        "safe result query",
      ])
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Connections.layer,
          Commands.layer.pipe(
            Layer.provide(
              Commands.secretContinuationD1Layer.pipe(
                Layer.provideMerge(PluginTurns.layer),
              ),
            ),
          ),
        ).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              ConnectionStore.layer,
              Notices.layer,
              layerD1,
              authentication,
              pairing,
              AdmissionD1.layer,
            ).pipe(Layer.provideMerge(ConnectionStore.layer)),
          ),
        ),
      ),
      Effect.provideService(D1Binding, binding),
      Effect.provideService(ExecutionRuntime, {
        now: Effect.succeed(1000),
        nextAttemptId: Effect.sync(() =>
          P.AttemptId.make(`status-attempt-${++attempt}`),
        ),
      }),
    ),
  )
})
