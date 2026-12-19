import { env } from "cloudflare:workers"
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
import { D1Binding } from "../src/storage/D1.ts"

const ownerToken = "fixture-owner-".repeat(8)
const machineToken = "fixture-machine-".repeat(8)
const machineId = P.MachineId.make("connector")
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

it("only the designated machine admits allowlisted messages with stable deduplication, without owner administration", async () => {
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
        actorIds: ["owner"],
        expectedRevision: 0,
      }
      expect((yield* call("configure", config, "connector"))?.status).toBe(401)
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
      const work = yield* (yield* Execution).listWork(machineId, {
        incarnationId: P.IncarnationId.make("process"),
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
      const claim = yield* execution.claim(machineId, {
        requestKey: initial.requestKey,
        incarnationId: P.IncarnationId.make("process"),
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
        sessionId: initial.sessionId,
        machineId,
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
      yield* execution.complete(machineId, {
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
        (yield* execution.listWork(machineId, {
          incarnationId: P.IncarnationId.make("process"),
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
      if (
        resetReceipt._tag === "Reset" &&
        afterResetReceipt._tag === "Admitted"
      )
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
        (yield* execution.listWork(machineId, {
          incarnationId: P.IncarnationId.make("process"),
          after: null,
          limit: 10,
        })).requests,
      ).toHaveLength(0)
      expect(
        (yield* call("configure", {
          ...config,
          actorIds: [],
          expectedRevision: 1,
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
