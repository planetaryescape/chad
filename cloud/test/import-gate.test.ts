import { env } from "cloudflare:workers"
import { Effect, Layer } from "effect"
import { expect, it } from "vitest"
import { layerD1 } from "../src/execution/D1.ts"
import * as P from "../src/execution/Protocol.ts"
import {
  Execution,
  ExecutionRuntime,
  Machines,
  Sessions,
} from "../src/execution/Services.ts"
import { gateLayer, guardApplication, ImportGate } from "../src/import/Gate.ts"
import { layer as plugins } from "../src/persistence/PluginStore.ts"
import { D1Binding } from "../src/storage/D1.ts"

const identity = {
  workspaceId: "workspace",
  importId: "gate-import",
  sourceDigest: "a".repeat(64),
  planDigest: "b".repeat(64),
}
const app = Layer.mergeAll(
  layerD1,
  gateLayer.pipe(Layer.provide(plugins)),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(D1Binding, env.DB),
      Layer.succeed(ExecutionRuntime, {
        now: Effect.succeed(1000),
        nextAttemptId: Effect.succeed(P.AttemptId.make("attempt")),
      }),
    ),
  ),
)
const run = <A, E>(
  effect: Effect.Effect<A, E, ImportGate | Machines | Sessions | Execution>,
) => Effect.runPromise(effect.pipe(Effect.provide(app)))

it("keeps the gate durable and fail-closed across interrupted operator calls", async () => {
  await run(
    Effect.gen(function* () {
      const gate = yield* ImportGate
      expect((yield* gate.acquire(identity)).phase).toBe("Staging")
    }),
  )
  await run(
    Effect.gen(function* () {
      const gate = yield* ImportGate
      expect((yield* gate.status)?.phase).toBe("Staging")
      expect(yield* gate.executionAllowed).toBe(false)
      expect((yield* gate.acquire(identity)).revision).toBe(1)
      expect(
        (yield* gate
          .acquire({ ...identity, importId: "other" })
          .pipe(Effect.flip)).reason,
      ).toBe("DestinationBusy")
      expect(
        (yield* gate.release(identity, "c".repeat(64)).pipe(Effect.flip))
          .reason,
      ).toBe("Conflict")
      const response = yield* guardApplication(
        new Request("https://fixture/api/workspace"),
        Effect.succeed(Response.json({ private: true })),
      )
      expect(response.status).toBe(503)
      expect(yield* gate.status).toMatchObject({
        phase: "Staging",
        revision: 1,
      })
    }),
  )
})

it("suppresses an application response that races gate acquisition", async () => {
  const response = await run(
    guardApplication(
      new Request("https://fixture/api/workspace"),
      Effect.gen(function* () {
        yield* (yield* ImportGate).acquire(identity)
        return Response.json({ private: "incomplete" })
      }),
    ),
  )
  expect(response.status).toBe(503)
  expect(await response.text()).not.toContain("incomplete")
})

it("refuses import start while a destination attempt is running", async () => {
  await run(
    Effect.gen(function* () {
      const machines = yield* Machines
      const sessions = yield* Sessions
      const execution = yield* Execution
      const gate = yield* ImportGate
      const machineId = P.MachineId.make("machine")
      const incarnationId = P.IncarnationId.make("incarnation")
      const sessionId = P.SessionId.make("session")
      yield* machines.register(
        P.RegisterMachineInput.make({
          machineId,
          name: "Fixture",
          capabilities: [],
          credentialHash: "sha256:fixture",
        }),
      )
      yield* machines.connect(
        machineId,
        P.ConnectInput.make({ machineId, incarnationId, protocolVersion: 1 }),
      )
      yield* sessions.create(
        P.CreateSessionInput.make({
          machineId,
          sessionId,
          threadId: P.ThreadId.make("thread"),
        }),
      )
      yield* sessions.admit(
        P.AdmitInput.make({
          sessionId,
          requestKey: P.RequestKey.make("request"),
          turnId: P.TurnId.make("turn"),
          payload: P.RequestPayload.cases.Message.make({
            text: "fixture",
            source: "fixture",
          }),
        }),
      )
      yield* execution.claim(
        machineId,
        P.ClaimInput.make({
          requestKey: P.RequestKey.make("request"),
          incarnationId,
          operationId: P.OperationId.make("claim"),
        }),
      )
      expect((yield* gate.acquire(identity).pipe(Effect.flip)).reason).toBe(
        "DestinationBusy",
      )
      expect(yield* gate.status).toBeNull()
    }),
  )
})

it("fences thread creation in the database while import owns the gate", async () => {
  await run(
    Effect.gen(function* () {
      const machines = yield* Machines
      const sessions = yield* Sessions
      const gate = yield* ImportGate
      const machineId = P.MachineId.make("machine")
      yield* machines.register(
        P.RegisterMachineInput.make({
          machineId,
          name: "Fixture",
          capabilities: [],
          credentialHash: "sha256:fixture",
        }),
      )
      yield* gate.acquire(identity)
      const result = yield* sessions
        .create(
          P.CreateSessionInput.make({
            machineId,
            sessionId: P.SessionId.make("racing-session"),
            threadId: P.ThreadId.make("thread"),
          }),
        )
        .pipe(Effect.result)
      expect(result._tag).toBe("Failure")
    }),
  )
  const rows = await env.DB.prepare(
    "SELECT session_id FROM execution_sessions WHERE session_id='racing-session'",
  ).all()
  expect(rows.results).toEqual([])
})

it("fences claims and new admissions after import pause acquisition", async () => {
  await run(
    Effect.gen(function* () {
      const machines = yield* Machines
      const sessions = yield* Sessions
      const execution = yield* Execution
      const gate = yield* ImportGate
      const machineId = P.MachineId.make("machine")
      const incarnationId = P.IncarnationId.make("incarnation")
      const sessionId = P.SessionId.make("session")
      yield* machines.register(
        P.RegisterMachineInput.make({
          machineId,
          name: "Fixture",
          capabilities: [],
          credentialHash: "sha256:fixture",
        }),
      )
      yield* machines.connect(
        machineId,
        P.ConnectInput.make({ machineId, incarnationId, protocolVersion: 1 }),
      )
      yield* sessions.create(
        P.CreateSessionInput.make({
          machineId,
          sessionId,
          threadId: P.ThreadId.make("thread"),
        }),
      )
      const input = P.AdmitInput.make({
        sessionId,
        requestKey: P.RequestKey.make("request"),
        turnId: P.TurnId.make("turn"),
        payload: P.RequestPayload.cases.Message.make({
          text: "fixture",
          source: "fixture",
        }),
      })
      yield* sessions.admit(input)
      yield* gate.acquire(identity)
      const heartbeat = yield* guardApplication(
        new Request("https://fixture/api/machines/heartbeat", {
          method: "POST",
          headers: { "x-chad-machine-id": machineId },
        }),
        machines
          .heartbeat(
            machineId,
            P.MachineIdentity.make({ machineId, incarnationId }),
          )
          .pipe(Effect.map((machine) => Response.json(machine))),
      )
      expect(heartbeat.status).toBe(200)
      const admission = yield* sessions
        .admit({
          ...input,
          requestKey: P.RequestKey.make("another"),
          turnId: P.TurnId.make("another"),
        })
        .pipe(Effect.result)
      const claim = yield* execution
        .claim(
          machineId,
          P.ClaimInput.make({
            incarnationId,
            requestKey: input.requestKey,
            operationId: P.OperationId.make("claim"),
          }),
        )
        .pipe(Effect.result)
      expect(admission._tag).toBe("Failure")
      expect(claim._tag).toBe("Failure")
    }),
  )
  const rows = await env.DB.prepare(
    "SELECT request_key FROM execution_requests ORDER BY request_key",
  ).all()
  expect(rows.results).toEqual([{ request_key: "request" }])
  const attempts = await env.DB.prepare(
    "SELECT attempt_id FROM execution_attempts",
  ).all()
  expect(attempts.results).toEqual([])
})
