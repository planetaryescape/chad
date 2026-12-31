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
import * as AdmissionD1 from "../src/connections/AdmissionD1.ts"
import { Receipt } from "../src/connections/Admission.ts"
import * as Connections from "../src/connections/Connections.ts"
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
import { sourceReceipts } from "../src/import/execution-schema.ts"
import * as Source from "../src/import/Source.ts"
import * as ConnectionStore from "../src/persistence/ConnectionStore.ts"
import { D1Binding } from "../src/storage/D1.ts"

const ownerToken = "fixture-import-owner-".repeat(8)
const machineToken = "fixture-import-machine-".repeat(8)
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

it("suppresses imported consumed source events through authenticated ingress before and after reset without suppressing unresolved unmapped turns", async () => {
  await env.DB.exec(
    "CREATE TABLE IF NOT EXISTS import_execution_receipts (workspace_id TEXT NOT NULL, kind TEXT NOT NULL, source_key TEXT NOT NULL, import_id TEXT NOT NULL, plan_digest TEXT NOT NULL, session_id TEXT, turn_id TEXT, value TEXT NOT NULL, PRIMARY KEY(workspace_id,kind,source_key))",
  )
  await Effect.runPromise(
    Effect.gen(function* () {
      const machineId = P.MachineId.make("connector")
      const machines = yield* Machines
      const sessions = yield* Sessions
      const execution = yield* Execution
      for (const id of ["connector", "other"]) {
        const machine = P.MachineId.make(id)
        yield* machines.register({
          machineId: machine,
          name: id,
          credentialHash: "fixture",
          capabilities: [],
        })
        yield* machines.connect(machine, {
          machineId: machine,
          incarnationId: P.IncarnationId.make(`process-${id}`),
          protocolVersion: 1,
        })
      }
      const hash = Array.from(
        new Uint8Array(
          yield* Effect.promise(() =>
            crypto.subtle.digest(
              "SHA-256",
              new TextEncoder().encode(
                JSON.stringify(["workspace", "discord", "thread"]),
              ),
            ),
          ),
        ),
        (byte) => byte.toString(16).padStart(2, "0"),
      ).join("")
      const sessionId = P.SessionId.make("preserved-source-session")
      yield* sessions.create({
        sessionId,
        threadId: P.ThreadId.make(`chat-thread:${hash}`),
        machineId,
      })
      const db = drizzle(env.DB)
      const seed = (
        kind: string,
        key: string,
        value: unknown,
        turnId: string | null,
      ) =>
        Effect.promise(() =>
          db
            .insert(sourceReceipts)
            .values({
              workspaceId: "workspace",
              kind,
              sourceKey: `message/discord:thread/${key}`,
              importId: "fixture-import",
              planDigest: "fixture-digest",
              sessionId: kind === "steers" ? null : sessionId,
              turnId,
              value: JSON.stringify(value),
            })
            .run(),
        )
      const turn = Source.Turn.make({
        request_key: "message/discord:thread/completed",
        turn_id: "preserved-turn",
        session_id: sessionId,
        origin: "message",
        origin_plugin: null,
        origin_label: null,
        started_at: 10,
        ended_at: 20,
        outcome: "answered",
        failure: null,
        failure_detail: null,
        status_message_id: null,
        starts: 1,
        graceful_cuts: 0,
        model: "fixture",
        input_tokens: 1,
        output_tokens: 1,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        context_tokens: 1,
      })
      yield* seed("turns", "completed", turn, "preserved-turn")
      yield* seed(
        "prompts",
        "prompt",
        { request_key: "message/discord:thread/prompt", session_id: sessionId },
        null,
      )
      yield* seed(
        "steers",
        "steer",
        {
          request_key: "message/discord:thread/steer",
          turn_id: "preserved-turn",
        },
        "preserved-turn",
      )
      yield* seed(
        "commands",
        "command",
        {
          event_key: "message/discord:thread/command",
          thread: "discord:thread",
          ran_at: 30,
        },
        null,
      )
      yield* seed(
        "turns",
        "pending",
        {
          ...turn,
          request_key: "message/discord:thread/pending",
          turn_id: "pending-turn",
          ended_at: null,
          outcome: null,
        },
        "pending-turn",
      )
      const handler = yield* makeConnectionsHandler
      const call = Effect.fnUntraced(function* (
        route: string,
        body: unknown,
        machine: string | null = "connector",
      ) {
        const response = yield* handler(
          new Request(`https://chad.example/api/connections/${route}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${machine === null ? ownerToken : machineToken}`,
              ...(machine === null ? {} : { "x-chad-machine-id": machine }),
            },
            body: JSON.stringify(body),
          }),
        )
        if (response === undefined)
          return yield* Effect.die("Missing connection response")
        return {
          status: response.status,
          value: yield* Effect.promise(() => response.json()),
        }
      })
      const config = {
        workspaceId: "workspace",
        connectionId: "discord",
        connectorId: "connector",
        actorIds: ["owner"],
        expectedRevision: 0,
      }
      expect((yield* call("configure", config, null)).status).toBe(200)
      const incoming = {
        workspaceId: "workspace",
        connectionId: "discord",
        actorId: "owner",
        threadId: "thread",
        text: "Replay",
        messageId: "completed",
      }
      for (const [id, disposition] of [
        ["completed", "Completed"],
        ["prompt", "PromptConsumed"],
        ["steer", "Steered"],
        ["command", "CommandConsumed"],
      ]) {
        const replay = yield* call("ingest", { ...incoming, messageId: id })
        expect(replay.status).toBe(200)
        expect(replay.value).toMatchObject({
          _tag: "Imported",
          sessionId,
          disposition,
          sourceKey: `message/discord:thread/${id}`,
        })
      }
      expect(
        (yield* call("ingest", { ...incoming, messageId: "pending" })).status,
      ).toBe(409)
      yield* sessions.admit({
        sessionId,
        requestKey: P.RequestKey.make("message/discord:thread/pending"),
        turnId: P.TurnId.make("pending-turn"),
        payload: {
          _tag: "Message",
          source: "fixture-import",
          text: "Imported pending request",
        },
      })
      const pending = yield* call("ingest", {
        ...incoming,
        messageId: "pending",
      })
      expect(pending.value).toMatchObject({
        _tag: "Imported",
        disposition: "Pending",
      })
      const listWork = () =>
        execution.listWork(machineId, {
          incarnationId: P.IncarnationId.make("process-connector"),
          after: null,
          limit: 100,
        })
      expect((yield* listWork()).requests).toHaveLength(1)
      const fresh = yield* call("ingest", { ...incoming, messageId: "new" })
      expect(fresh.status).toBe(200)
      expect(fresh.value).toMatchObject({
        _tag: "Admitted",
        request: { sessionId },
      })
      const reset = yield* call("ingest", {
        ...incoming,
        messageId: "reset",
        command: "reset",
      })
      expect(reset.status).toBe(200)
      const resetReceipt = yield* Schema.decodeUnknownEffect(Receipt)(
        reset.value,
      )
      expect(resetReceipt._tag).toBe("Reset")
      if (resetReceipt._tag !== "Reset")
        return yield* Effect.die("Missing successor")
      yield* sessions.reassign({
        sessionId: resetReceipt.session.sessionId,
        machineId: P.MachineId.make("other"),
        expectedRevision: resetReceipt.session.revision,
      })
      expect((yield* call("ingest", incoming)).value).toMatchObject({
        _tag: "Imported",
        sessionId,
        disposition: "Completed",
      })
      expect(
        (yield* call("ingest", { ...incoming, messageId: "pending" })).value,
      ).toMatchObject({ _tag: "Imported", disposition: "Cancelled" })
      expect(
        (yield* call("ingest", { ...incoming, messageId: "new" })).value,
      ).toEqual(fresh.value)
      expect((yield* listWork()).requests).toHaveLength(0)
      expect((yield* call("ingest", incoming, "other")).status).toBe(403)
      expect(
        (yield* call("ingest", { ...incoming, actorId: "stranger" })).status,
      ).toBe(403)
      expect(
        (yield* call("configure", { ...config, connectionId: "wrong" }, null))
          .status,
      ).toBe(200)
      expect(
        (yield* call("ingest", { ...incoming, connectionId: "wrong" })).status,
      ).toBe(403)
    }).pipe(
      Effect.provide(
        Connections.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              ConnectionStore.layer,
              layerD1,
              authentication,
              WorkerPairing.layer.pipe(
                Layer.provide(D1ExecutionStore.layer),
                Layer.provide(CredentialCryptoLive),
              ),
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
