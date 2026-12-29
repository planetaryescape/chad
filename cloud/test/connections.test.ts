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
import * as Connections from "../src/connections/Connections.ts"
import * as AdmissionD1 from "../src/connections/AdmissionD1.ts"
import { Admission, Receipt } from "../src/connections/Admission.ts"
import { makeConnectionsHandler } from "../src/connections/Http.ts"
import { layerD1 } from "../src/execution/D1.ts"
import * as P from "../src/execution/Protocol.ts"
import {
  Execution,
  ExecutionRuntime,
  Machines,
} from "../src/execution/Services.ts"
import * as ConnectionStore from "../src/persistence/ConnectionStore.ts"
import { connectionOwners } from "../src/persistence/schema.ts"
import { D1Binding } from "../src/storage/D1.ts"

const ownerToken = "fixture-owner-".repeat(8)
const machineToken = "fixture-machine-".repeat(8)
const machineId = P.MachineId.make("connector")
const executorId = P.MachineId.make("executor")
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
