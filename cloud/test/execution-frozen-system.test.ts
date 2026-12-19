import { env } from "cloudflare:workers"
import { Effect } from "effect"
import { expect, it } from "vitest"
import { layerD1 } from "../src/execution/D1.js"
import * as P from "../src/execution/Protocol.js"
import {
  Execution,
  ExecutionRuntime,
  Machines,
  Sessions,
} from "../src/execution/Services.js"
import { D1Binding } from "../src/storage/D1.js"

let attempt = 0
const runtime = {
  now: Effect.succeed(1000),
  nextAttemptId: Effect.sync(() =>
    P.AttemptId.make(`frozen-attempt-${++attempt}`),
  ),
}
const run = <A, E>(
  program: Effect.Effect<A, E, Machines | Sessions | Execution>,
) =>
  Effect.runPromise(
    program.pipe(
      Effect.provide(layerD1),
      Effect.provideService(D1Binding, env.DB),
      Effect.provideService(ExecutionRuntime, runtime),
    ),
  )

it("persists the frozen system separately from the native execution environment across fresh service layers", async () => {
  const machineId = P.MachineId.make("frozen-machine")
  const incarnationId = P.IncarnationId.make("frozen-process")
  const sessionId = P.SessionId.make("frozen-session")
  const requestKey = P.RequestKey.make("frozen-request")
  const system =
    "Actual frozen agent instructions\nTool declarations\nAGENTS.md: preserve the workspace 🧭"
  const environment = {
    cwd: "/machine/session/work",
    baseline: ["AGENTS.md"],
    seen: ["work/AGENTS.md"],
  }
  const nativeState = {
    version: 1,
    sourceSessionId: "source-session",
    chunks: { context: "preserved chunk" },
    generation: 7,
    fingerprint: "original-fingerprint",
    lastMessageId: "owner-message",
    lastMessageAt: 100,
    tasks: [{ id: "uncertain-task", kind: "bash" }],
  }
  const reference = await run(
    Effect.gen(function* () {
      const machines = yield* Machines
      const sessions = yield* Sessions
      const execution = yield* Execution
      yield* machines.register(
        P.RegisterMachineInput.make({
          machineId,
          name: "Frozen machine",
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
          sessionId,
          machineId,
          threadId: P.ThreadId.make("frozen-thread"),
          context: {
            history: [{ message: "one" }, { message: "two" }],
            system: null,
            environment,
          },
        }),
      )
      yield* sessions.admit(
        P.AdmitInput.make({
          sessionId,
          requestKey,
          turnId: P.TurnId.make("frozen-turn"),
          payload: P.RequestPayload.cases.Message.make({
            text: "continue",
            source: "fixture",
          }),
        }),
      )
      const claimed = yield* execution.claim(
        machineId,
        P.ClaimInput.make({
          requestKey,
          incarnationId,
          operationId: P.OperationId.make("frozen-claim"),
        }),
      )
      if (claimed._tag !== "Granted")
        throw new Error("fixture claim was not granted")
      yield* execution.checkpoint(
        machineId,
        P.CheckpointInput.make({
          execution: claimed.execution,
          operationId: P.OperationId.make("frozen-system"),
          firstSequence: 0,
          events: [
            { _tag: "Context", update: { _tag: "System", system } },
            {
              _tag: "Context",
              update: { _tag: "TurnMetadata", model: "fixture/model" },
            },
            {
              _tag: "Context",
              update: { _tag: "NativeState", value: nativeState },
            },
          ],
        }),
      )
      const snapshot = yield* execution.snapshot(machineId, claimed.execution)
      expect(snapshot.system).toBe(system)
      expect(snapshot.environment).toEqual(environment)
      expect(snapshot.nativeState).toEqual(nativeState)
      const invalid = yield* Effect.result(
        execution.checkpoint(
          machineId,
          P.CheckpointInput.make({
            execution: claimed.execution,
            operationId: P.OperationId.make("invalid-system"),
            firstSequence: 3,
            events: [
              { _tag: "Context", update: { _tag: "System", system: 42 } },
            ],
          }),
        ),
      )
      expect(invalid._tag).toBe("Failure")
      const invalidState = yield* Effect.result(
        execution.checkpoint(
          machineId,
          P.CheckpointInput.make({
            execution: claimed.execution,
            operationId: P.OperationId.make("invalid-native-state"),
            firstSequence: 3,
            events: [{ _tag: "Context", update: { _tag: "NativeState" } }],
          }),
        ),
      )
      expect(invalidState._tag).toBe("Failure")
      yield* execution.checkpoint(
        machineId,
        P.CheckpointInput.make({
          execution: claimed.execution,
          operationId: P.OperationId.make("frozen-environment"),
          firstSequence: 3,
          events: [
            {
              _tag: "Context",
              update: { ...environment, cwd: "/machine/session/next" },
            },
          ],
        }),
      )
      return claimed.execution
    }),
  )
  await run(
    Effect.gen(function* () {
      const execution = yield* Execution
      const machines = yield* Machines
      const snapshot = yield* execution.snapshot(machineId, reference)
      expect(snapshot.system).toBe(system)
      expect(snapshot.environment).toEqual({
        ...environment,
        cwd: "/machine/session/next",
      })
      expect(snapshot.committedThrough).toBe(3)
      const incarnationId = P.IncarnationId.make("frozen-process-2")
      yield* machines.connect(
        machineId,
        P.ConnectInput.make({ machineId, incarnationId, protocolVersion: 1 }),
      )
      const resumed = yield* execution.reconcile(
        machineId,
        P.ReconcileInput.make({
          execution: reference,
          incarnationId,
          operationId: P.OperationId.make("frozen-reconcile"),
          authorization: {
            _tag: "PredecessorStopped",
            evidence: "fixture predecessor stopped",
          },
          note: "fixture recovery",
        }),
      )
      if (resumed._tag !== "Resumed") throw new Error("fixture was not resumed")
      let after: number | null = null
      let revision: number | null = null
      let pages = 0
      do {
        const page: P.Snapshot = yield* execution.snapshot(
          machineId,
          resumed.execution,
          {
            execution: resumed.execution,
            after,
            expectedRevision: revision,
            limit: 1,
          },
        )
        expect(page.nativeState).toEqual(nativeState)
        expect(page.system).toBe(system)
        expect(page.environment).toEqual({
          ...environment,
          cwd: "/machine/session/next",
        })
        after = page.next
        revision = page.revision
        pages++
      } while (after !== null)
      expect(pages).toBe(2)
    }),
  )
})
