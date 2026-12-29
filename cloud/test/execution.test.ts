import { env } from "cloudflare:workers"
import { Effect, Ref } from "effect"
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

const machineA = P.MachineId.make("fixture-a")
const machineB = P.MachineId.make("fixture-b")
const incarnationA = P.IncarnationId.make("process-a")
const incarnationB = P.IncarnationId.make("process-b")
const sessionA = P.SessionId.make("session-a")
const sessionB = P.SessionId.make("session-b")
const identityA = P.MachineIdentity.make({
  machineId: machineA,
  incarnationId: incarnationA,
})

const run = <A, E>(
  program: Effect.Effect<A, E, Machines | Sessions | Execution>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sequence = yield* Ref.make(0)
      return yield* program.pipe(
        Effect.provide(layerD1),
        Effect.provideService(D1Binding, env.DB),
        Effect.provideService(ExecutionRuntime, {
          now: Effect.succeed(1000),
          nextAttemptId: Ref.updateAndGet(sequence, (n) => n + 1).pipe(
            Effect.map((n) => P.AttemptId.make(`attempt-${n}`)),
          ),
        }),
      )
    }),
  )

const fixture = Effect.gen(function* () {
  const machines = yield* Machines
  const sessions = yield* Sessions
  const execution = yield* Execution
  yield* machines.register(
    P.RegisterMachineInput.make({
      machineId: machineA,
      name: "Machine A",
      capabilities: ["fixture"],
      credentialHash: "sha256:fixture-a",
    }),
  )
  yield* machines.register(
    P.RegisterMachineInput.make({
      machineId: machineB,
      name: "Machine B",
      capabilities: ["fixture"],
      credentialHash: "sha256:fixture-b",
    }),
  )
  yield* machines.connect(
    machineA,
    P.ConnectInput.make({ ...identityA, protocolVersion: 1 }),
  )
  yield* machines.connect(
    machineB,
    P.ConnectInput.make({
      machineId: machineB,
      incarnationId: incarnationB,
      protocolVersion: 1,
    }),
  )
  yield* sessions.create(
    P.CreateSessionInput.make({
      sessionId: sessionA,
      threadId: P.ThreadId.make("thread-a"),
      machineId: machineA,
    }),
  )
  yield* sessions.create(
    P.CreateSessionInput.make({
      sessionId: sessionB,
      threadId: P.ThreadId.make("thread-b"),
      machineId: machineB,
    }),
  )
  return { machines, sessions, execution }
})

const admission = (sessionId: P.SessionId, key: string) =>
  P.AdmitInput.make({
    sessionId,
    requestKey: P.RequestKey.make(key),
    turnId: P.TurnId.make(`turn:${key}`),
    payload: P.RequestPayload.cases.Message.make({
      text: key,
      source: "fixture",
    }),
  })

const claimInput = (key: string, operationId = `claim:${key}`) =>
  P.ClaimInput.make({
    requestKey: P.RequestKey.make(key),
    incarnationId: incarnationA,
    operationId: P.OperationId.make(operationId),
  })

it("drains new work without stopping active work and keeps drain state across reconnects", () =>
  run(
    Effect.gen(function* () {
      const { machines, sessions, execution } = yield* fixture
      yield* sessions.admit(admission(sessionA, "active-before-drain"))
      const granted = yield* execution.claim(
        machineA,
        claimInput("active-before-drain"),
      )
      if (granted._tag !== "Granted")
        return yield* Effect.fail("Expected granted claim")
      yield* sessions.admit(admission(sessionA, "wait-until-resumed"))
      const current = yield* machines.heartbeat(machineA, identityA)
      const draining = yield* machines.setDraining({
        machineId: machineA,
        expectedRevision: current.revision,
        draining: true,
      })
      expect(draining.draining).toBe(true)
      expect(
        yield* Effect.flip(
          machines.setDraining({
            machineId: machineA,
            expectedRevision: current.revision,
            draining: false,
          }),
        ),
      ).toMatchObject({ reason: "RevisionConflict" })
      expect(
        yield* execution.claim(machineA, claimInput("active-before-drain")),
      ).toEqual(granted)
      yield* execution.complete(machineA, {
        execution: granted.execution,
        operationId: P.OperationId.make("finish-while-draining"),
        outcome: { _tag: "Succeeded", result: "finished safely" },
        checkpoint: { firstSequence: 0, events: [] },
      })
      const incarnationId = P.IncarnationId.make("draining-restarted")
      yield* machines.connect(machineA, {
        machineId: machineA,
        incarnationId,
        protocolVersion: 1,
      })
      const restarted = yield* machines.reportCapabilities(machineA, {
        machineId: machineA,
        incarnationId,
        capabilities: ["fixture"],
      })
      expect(restarted.draining).toBe(true)
      expect(
        yield* execution.listWork(machineA, {
          incarnationId,
          after: null,
          limit: 10,
        }),
      ).toEqual({ requests: [], next: null })
      const pending = {
        ...claimInput("wait-until-resumed"),
        incarnationId,
      }
      expect(
        yield* Effect.flip(execution.claim(machineA, pending)),
      ).toMatchObject({ reason: "MachineDraining" })
      const resumed = yield* machines.setDraining({
        machineId: machineA,
        expectedRevision: restarted.revision,
        draining: false,
      })
      expect(resumed.draining).toBe(false)
      expect(
        (yield* execution.listWork(machineA, {
          incarnationId,
          after: null,
          limit: 10,
        })).requests.map((request) => request.requestKey),
      ).toEqual(["wait-until-resumed"])
      expect((yield* execution.claim(machineA, pending))._tag).toBe("Granted")
    }),
  ))

it("pins work, deduplicates races and committed retries, and commits ordered events with completion", () =>
  run(
    Effect.gen(function* () {
      const { machines, sessions, execution } = yield* fixture
      const admitted = yield* Effect.all(
        [
          sessions.admit(admission(sessionA, "request-a")),
          sessions.admit(admission(sessionA, "request-a")),
        ],
        { concurrency: 2 },
      )
      expect(admitted[0]).toEqual(admitted[1])
      yield* sessions.admit(admission(sessionB, "request-b"))
      const page = yield* execution.listWork(
        machineA,
        P.ListWorkInput.make({
          incarnationId: incarnationA,
          after: null,
          limit: 10,
        }),
      )
      expect(page.requests.map((request) => request.requestKey)).toEqual([
        "request-a",
      ])
      expect(
        yield* Effect.flip(
          execution.claim(
            machineB,
            P.ClaimInput.make({
              requestKey: P.RequestKey.make("request-a"),
              incarnationId: incarnationB,
              operationId: P.OperationId.make("wrong"),
            }),
          ),
        ),
      ).toMatchObject({ reason: "WrongMachine" })
      const claims = yield* Effect.all(
        [
          execution.claim(machineA, claimInput("request-a")),
          execution.claim(machineA, claimInput("request-a")),
        ],
        { concurrency: 2 },
      )
      expect(claims[0]).toEqual(claims[1])
      const granted = claims[0]
      if (granted === undefined || granted._tag !== "Granted")
        return yield* Effect.fail("Expected granted claim")
      expect(
        (yield* execution.listAttempts(machineA, {
          incarnationId: incarnationA,
          after: null,
          limit: 1,
        })).attempts.map((attempt) => attempt.execution),
      ).toEqual([granted.execution])
      expect(
        yield* execution.snapshot(machineA, granted.execution),
      ).toMatchObject({
        history: [],
        prompt: "request-a",
        promptHeld: false,
        resumed: false,
        committedThrough: -1,
      })
      expect(
        yield* Effect.flip(
          execution.claim(machineA, claimInput("request-a", "competing")),
        ),
      ).toMatchObject({ reason: "UnresolvedAttempt" })
      const event = P.ExecutionEvent.cases.History.make({
        message: { role: "assistant", text: "saved" },
      })
      const checkpoint = P.CheckpointInput.make({
        execution: granted.execution,
        operationId: P.OperationId.make("checkpoint"),
        firstSequence: 0,
        events: [event],
      })
      expect(yield* execution.checkpoint(machineA, checkpoint)).toEqual({
        committedThrough: 0,
      })
      expect(yield* execution.checkpoint(machineA, checkpoint)).toEqual({
        committedThrough: 0,
      })
      expect(
        yield* execution.checkpoint(machineA, {
          ...checkpoint,
          operationId: P.OperationId.make("same-event-new-operation"),
        }),
      ).toEqual({ committedThrough: 0 })
      expect(
        yield* Effect.flip(
          execution.checkpoint(machineA, {
            ...checkpoint,
            operationId: P.OperationId.make("contradictory"),
            events: [
              P.ExecutionEvent.cases.History.make({
                message: "not the saved event",
              }),
            ],
          }),
        ),
      ).toMatchObject({ reason: "SequenceConflict" })
      expect(
        yield* Effect.flip(
          execution.checkpoint(machineA, {
            ...checkpoint,
            operationId: P.OperationId.make("gap"),
            firstSequence: 3,
          }),
        ),
      ).toMatchObject({ reason: "SequenceConflict" })
      const completion = P.CompleteInput.make({
        execution: granted.execution,
        operationId: P.OperationId.make("complete"),
        outcome: P.TurnOutcome.cases.Succeeded.make({ result: "done" }),
        checkpoint: {
          firstSequence: 1,
          events: [
            P.ExecutionEvent.cases.Usage.make({
              inputTokens: 5,
              outputTokens: 8,
              costUsd: 0.01,
            }),
          ],
        },
      })
      const finished = yield* execution.complete(machineA, completion)
      expect(finished.committedThrough).toBe(1)
      expect(yield* execution.complete(machineA, completion)).toEqual(finished)
      expect(
        yield* Effect.flip(
          execution.complete(machineA, {
            ...completion,
            outcome: P.TurnOutcome.cases.Failed.make({
              reason: "contradiction",
            }),
          }),
        ),
      ).toMatchObject({ reason: "RequestConflict" })
      expect(
        yield* execution.claim(
          machineA,
          claimInput("request-a", "after-finished"),
        ),
      ).toEqual({
        _tag: "AlreadyFinished",
        outcome: completion.outcome,
      })
      expect(
        (yield* execution.listAttempts(machineA, {
          incarnationId: incarnationA,
          after: null,
          limit: 1,
        })).attempts,
      ).toEqual([])
      expect(
        yield* execution.events(machineA, {
          execution: granted.execution,
          afterSequence: -1,
          limit: 10,
        }),
      ).toEqual([
        { sequence: 0, event },
        { sequence: 1, event: completion.checkpoint.events[0] },
      ])
      expect(
        JSON.stringify(yield* machines.list({ after: null, limit: 10 })),
      ).not.toContain("sha256")
    }),
  ))

it("keeps ownership through contact loss and only resumes the same turn after explicit predecessor reconciliation", () =>
  run(
    Effect.gen(function* () {
      const { machines, sessions, execution } = yield* fixture
      const metadata = {
        connection: "discord",
        threadId: "original-thread",
        messageId: "original-message",
        attachmentIds: ["original-image"],
      }
      yield* sessions.admit(
        P.AdmitInput.make({
          ...admission(sessionA, "restart"),
          payload: {
            _tag: "Message",
            text: "restart",
            source: "fixture",
            metadata,
          },
        }),
      )
      const granted = yield* execution.claim(machineA, claimInput("restart"))
      if (granted._tag !== "Granted")
        return yield* Effect.fail("Expected granted claim")
      yield* execution.checkpoint(
        machineA,
        P.CheckpointInput.make({
          execution: granted.execution,
          operationId: P.OperationId.make("before-restart"),
          firstSequence: 0,
          events: [
            P.ExecutionEvent.cases.Usage.make({
              inputTokens: 100,
              outputTokens: 10,
              costUsd: 1,
              cacheRead: 50,
              cacheWrite: 20,
              contextTokens: 60,
            }),
          ],
        }),
      )
      yield* machines.contactLost(identityA)
      expect(
        (yield* execution.getAttempt(machineA, granted.execution)).state,
      ).toBe("Running")
      const current = yield* sessions.get(sessionA)
      expect(
        yield* Effect.flip(
          sessions.reassign({
            sessionId: sessionA,
            machineId: machineB,
            expectedRevision: current.revision,
          }),
        ),
      ).toMatchObject({ reason: "UnresolvedAttempt" })
      expect(
        yield* Effect.flip(
          execution.claim(machineA, claimInput("restart", "during-loss")),
        ),
      ).toMatchObject({ reason: "UnresolvedAttempt" })
      yield* execution.interrupt(
        machineA,
        P.InterruptInput.make({
          execution: granted.execution,
          operationId: P.OperationId.make("interrupted"),
          reason: "Process stopped at checkpoint",
        }),
      )
      const nextIncarnation = P.IncarnationId.make("process-a-next")
      yield* machines.connect(
        machineA,
        P.ConnectInput.make({
          machineId: machineA,
          incarnationId: nextIncarnation,
          protocolVersion: 1,
        }),
      )
      expect(
        yield* Effect.flip(machines.heartbeat(machineA, identityA)),
      ).toMatchObject({ reason: "StaleIncarnation" })
      expect(
        yield* Effect.flip(
          machines.connect(
            machineA,
            P.ConnectInput.make({ ...identityA, protocolVersion: 1 }),
          ),
        ),
      ).toMatchObject({ reason: "StaleIncarnation" })
      expect(
        yield* Effect.flip(
          execution.claim(machineA, {
            ...claimInput("restart", "not-reconciled"),
            incarnationId: nextIncarnation,
          }),
        ),
      ).toMatchObject({ reason: "UnresolvedAttempt" })
      const reconcile = P.ReconcileInput.make({
        execution: granted.execution,
        incarnationId: nextIncarnation,
        operationId: P.OperationId.make("reconcile"),
        authorization: {
          _tag: "PredecessorStopped",
          evidence:
            "Fixture local machine lock acquired after predecessor exit",
        },
        note: "Resuming saved turn after confirmed restart",
      })
      const resumed = yield* execution.reconcile(machineA, reconcile)
      expect(yield* execution.reconcile(machineA, reconcile)).toEqual(resumed)
      if (resumed._tag !== "Resumed")
        return yield* Effect.fail("Expected resumed attempt")
      expect(resumed.execution.turnId).toBe(granted.execution.turnId)
      expect(resumed.execution.attemptId).not.toBe(granted.execution.attemptId)
      expect(resumed.committedThrough).toBe(1)
      expect(
        yield* execution.snapshot(machineA, resumed.execution),
      ).toMatchObject({
        resumed: true,
        metadata,
        threadId: "thread-a",
        payload: {
          _tag: "Message",
          text: "restart",
          source: "fixture",
          metadata,
        },
        usage: {
          inputTokens: 100,
          outputTokens: 10,
          cacheRead: 50,
          cacheWrite: 20,
          contextTokens: 60,
        },
      })
      const history = yield* execution.events(machineA, {
        execution: resumed.execution,
        afterSequence: -1,
        limit: 10,
      })
      expect(history.map((item) => item.event._tag)).toEqual([
        "Usage",
        "Restart",
      ])
      expect(
        yield* Effect.flip(
          execution.checkpoint(
            machineA,
            P.CheckpointInput.make({
              execution: granted.execution,
              operationId: P.OperationId.make("stale-checkpoint"),
              firstSequence: 1,
              events: [],
            }),
          ),
        ),
      ).toMatchObject({ reason: "StaleIncarnation" })
    }),
  ))

it("durably scopes steering and stop to an attempt and holds reset successors behind an unresolved predecessor", () =>
  run(
    Effect.gen(function* () {
      const { sessions, execution } = yield* fixture
      yield* sessions.admit(admission(sessionA, "old-active"))
      yield* sessions.admit(admission(sessionA, "old-pending"))
      const granted = yield* execution.claim(machineA, claimInput("old-active"))
      if (granted._tag !== "Granted")
        return yield* Effect.fail("Expected granted claim")
      const steering = P.ControlInput.make({
        sessionId: sessionA,
        operationId: P.OperationId.make("steer"),
        control: { _tag: "Steer", text: "New direction" },
      })
      const control = yield* sessions.control(steering)
      expect(yield* sessions.control(steering)).toEqual(control)
      yield* sessions.control(
        P.ControlInput.make({
          sessionId: sessionA,
          operationId: P.OperationId.make("stop"),
          control: { _tag: "Stop", reason: "Owner requested" },
        }),
      )
      expect(
        (yield* execution.getAttempt(machineA, granted.execution)).state,
      ).toBe("Running")
      const controls = yield* execution.listControls(machineA, {
        execution: granted.execution,
        after: null,
        limit: 10,
      })
      expect(controls.controls.map((item) => item.control._tag)).toEqual([
        "Steer",
        "Stop",
      ])
      yield* execution.acknowledgeControl(machineA, {
        execution: granted.execution,
        operationId: control.operationId,
      })
      yield* execution.acknowledgeControl(machineA, {
        execution: granted.execution,
        operationId: control.operationId,
      })
      const current = yield* sessions.get(sessionA)
      const reset = P.ResetInput.make({
        sessionId: sessionA,
        successorId: P.SessionId.make("successor"),
        expectedRevision: current.revision,
        operationId: P.OperationId.make("reset"),
      })
      const successor = yield* sessions.reset(reset)
      expect(yield* sessions.reset(reset)).toEqual(successor)
      expect((yield* sessions.get(sessionA)).ended).toBe(true)
      yield* sessions.admit(admission(successor.sessionId, "successor-request"))
      expect(
        yield* Effect.flip(
          execution.claim(machineA, claimInput("successor-request")),
        ),
      ).toMatchObject({ reason: "UnresolvedAttempt" })
      expect(
        (yield* execution.listWork(machineA, {
          incarnationId: incarnationA,
          after: null,
          limit: 10,
        })).requests,
      ).toEqual([])
      yield* execution.complete(
        machineA,
        P.CompleteInput.make({
          execution: granted.execution,
          operationId: P.OperationId.make("confirmed-stop"),
          outcome: { _tag: "Stopped", reason: "Executor confirmed stop" },
          checkpoint: { firstSequence: 0, events: [] },
        }),
      )
      const replacement = yield* execution.claim(
        machineA,
        claimInput("successor-request"),
      )
      expect(replacement._tag).toBe("Granted")
      expect(
        yield* Effect.flip(
          execution.claim(machineA, claimInput("old-pending")),
        ),
      ).toMatchObject({ reason: "SessionEnded" })
    }),
  ))

it("bounds and paginates pending work, guards reassignment, and revokes access without releasing attempts", () =>
  run(
    Effect.gen(function* () {
      const { machines, sessions, execution } = yield* fixture
      for (const key of ["page-a", "page-b", "page-c"])
        yield* sessions.admit(admission(sessionA, key))
      yield* sessions.cancelPending(P.RequestKey.make("page-b"))
      yield* sessions.cancelPending(P.RequestKey.make("page-b"))
      const page = yield* execution.listWork(machineA, {
        incarnationId: incarnationA,
        after: null,
        limit: 1,
      })
      expect(page.requests.map((request) => request.requestKey)).toEqual([
        "page-a",
      ])
      expect(page.next).toBe("page-a")
      const next = yield* execution.listWork(machineA, {
        incarnationId: incarnationA,
        after: page.next,
        limit: 1,
      })
      expect(next.requests.map((request) => request.requestKey)).toEqual([
        "page-c",
      ])
      expect(next.next).toBe(null)
      const current = yield* sessions.get(sessionA)
      const reassigned = yield* sessions.reassign({
        sessionId: sessionA,
        machineId: machineB,
        expectedRevision: current.revision,
      })
      expect(
        yield* Effect.flip(
          sessions.reassign({
            sessionId: sessionA,
            machineId: machineA,
            expectedRevision: current.revision,
          }),
        ),
      ).toMatchObject({ reason: "RevisionConflict" })
      const claimed = yield* execution.claim(
        machineB,
        P.ClaimInput.make({
          requestKey: P.RequestKey.make("page-a"),
          incarnationId: incarnationB,
          operationId: P.OperationId.make("claim-on-b"),
        }),
      )
      if (claimed._tag !== "Granted")
        return yield* Effect.fail("Expected granted claim")
      expect(claimed.execution.machine.machineId).toBe(machineB)
      yield* machines.revoke(machineB)
      expect(
        yield* Effect.flip(execution.getAttempt(machineB, claimed.execution)),
      ).toMatchObject({ reason: "Forbidden" })
      const afterRevoke = yield* sessions.get(sessionA)
      expect(afterRevoke.machineId).toBe(reassigned.machineId)
      expect(
        yield* Effect.flip(
          sessions.reassign({
            sessionId: sessionA,
            machineId: machineA,
            expectedRevision: afterRevoke.revision,
          }),
        ),
      ).toMatchObject({ reason: "UnresolvedAttempt" })
      expect((yield* sessions.active(sessionA))?.execution).toEqual(
        claimed.execution,
      )
      const resolve = P.ResolveStoppedInput.make({
        execution: claimed.execution,
        operationId: P.OperationId.make("owner-confirmed-revoked-stop"),
        reason: "Fixture owner verified the revoked process stopped",
      })
      const stopped = yield* sessions.resolveStopped(resolve)
      expect(stopped.state).toBe("Finished")
      expect(yield* sessions.resolveStopped(resolve)).toEqual(stopped)
      const resolvedSession = yield* sessions.get(sessionA)
      expect(
        (yield* sessions.reassign({
          sessionId: sessionA,
          machineId: machineA,
          expectedRevision: resolvedSession.revision,
        })).machineId,
      ).toBe(machineA)
    }),
  ))

it("preserves admission order and resolves a reset predecessor without executing the ended session again", () =>
  run(
    Effect.gen(function* () {
      const { machines, sessions, execution } = yield* fixture
      yield* sessions.admit(admission(sessionA, "z-earlier"))
      yield* sessions.admit(admission(sessionA, "a-later"))
      expect(
        (yield* execution.listWork(machineA, {
          incarnationId: incarnationA,
          after: null,
          limit: 1,
        })).requests.map((request) => request.requestKey),
      ).toEqual(["z-earlier"])
      expect(
        yield* Effect.flip(execution.claim(machineA, claimInput("a-later"))),
      ).toMatchObject({ reason: "AttemptConflict" })
      const granted = yield* execution.claim(machineA, claimInput("z-earlier"))
      if (granted._tag !== "Granted")
        return yield* Effect.fail("Expected granted claim")
      for (const operationId of ["z-first", "a-second"]) {
        yield* sessions.control(
          P.ControlInput.make({
            sessionId: sessionA,
            operationId: P.OperationId.make(operationId),
            control: { _tag: "Steer", text: operationId },
          }),
        )
      }
      const first = yield* execution.listControls(machineA, {
        execution: granted.execution,
        after: null,
        limit: 1,
      })
      expect(first.controls.map((control) => control.operationId)).toEqual([
        "z-first",
      ])
      expect(
        (yield* execution.listControls(machineA, {
          execution: granted.execution,
          after: first.next,
          limit: 1,
        })).controls.map((control) => control.operationId),
      ).toEqual(["a-second"])
      const current = yield* sessions.get(sessionA)
      const successor = yield* sessions.reset(
        P.ResetInput.make({
          sessionId: sessionA,
          successorId: P.SessionId.make("reset-after-death"),
          expectedRevision: current.revision,
          operationId: P.OperationId.make("reset-before-reconcile"),
        }),
      )
      const incarnationId = P.IncarnationId.make("reset-recovery-process")
      yield* machines.connect(
        machineA,
        P.ConnectInput.make({
          machineId: machineA,
          incarnationId,
          protocolVersion: 1,
        }),
      )
      const resolved = yield* execution.reconcile(
        machineA,
        P.ReconcileInput.make({
          execution: granted.execution,
          incarnationId,
          operationId: P.OperationId.make("resolve-ended-predecessor"),
          authorization: {
            _tag: "PredecessorStopped",
            evidence: "Fixture lock acquired after process exit",
          },
          note: "Old session was reset",
        }),
      )
      expect(resolved._tag).toBe("Stopped")
      yield* sessions.admit(admission(successor.sessionId, "after-death"))
      const replacement = yield* execution.claim(machineA, {
        ...claimInput("after-death"),
        incarnationId,
      })
      expect(replacement._tag).toBe("Granted")
      if (replacement._tag === "Granted")
        expect(replacement.execution.sessionId).toBe(successor.sessionId)
      const oldAttempts = awaitableCount(sessionA)
      expect(yield* oldAttempts).toBe(1)
    }),
  ))

const awaitableCount = (sessionId: P.SessionId) =>
  Effect.promise(async () => {
    const row = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM execution_attempts WHERE session_id = ?",
    )
      .bind(sessionId)
      .first<{ count: number }>()
    return row?.count
  })

it("requires both owner-approved capabilities and current plugin readiness", () =>
  run(
    Effect.gen(function* () {
      const { machines, sessions, execution } = yield* fixture
      yield* sessions.admit(
        P.AdmitInput.make({
          sessionId: sessionB,
          requestKey: P.RequestKey.make("unapproved-plugin"),
          turnId: P.TurnId.make("unapproved-plugin-turn"),
          payload: { _tag: "Plugin", plugin: "unapproved", input: {} },
        }),
      )
      yield* machines.reportCapabilities(machineB, {
        machineId: machineB,
        incarnationId: incarnationB,
        capabilities: ["fixture", "unapproved"],
      })
      expect(
        yield* Effect.flip(
          execution.claim(machineB, {
            ...claimInput("unapproved-plugin"),
            incarnationId: incarnationB,
          }),
        ),
      ).toMatchObject({ reason: "UnavailableCapability" })
      expect(yield* sessions.active(sessionB)).toBeNull()
      const request = P.AdmitInput.make({
        sessionId: sessionA,
        requestKey: P.RequestKey.make("plugin"),
        turnId: P.TurnId.make("plugin-turn"),
        payload: { _tag: "Plugin", plugin: "fixture", input: {} },
      })
      yield* sessions.admit(request)
      expect(
        yield* Effect.flip(execution.claim(machineA, claimInput("plugin"))),
      ).toMatchObject({ reason: "UnavailableCapability" })
      expect(
        yield* Effect.flip(
          machines.reportCapabilities(machineB, {
            ...identityA,
            capabilities: ["fixture"],
          }),
        ),
      ).toMatchObject({ reason: "WrongMachine" })
      const ready = yield* machines.reportCapabilities(machineA, {
        ...identityA,
        capabilities: ["fixture"],
      })
      expect(ready.readyCapabilities).toEqual(["fixture"])
      yield* machines.heartbeat(machineA, identityA)
      const granted = yield* execution.claim(machineA, claimInput("plugin"))
      expect(granted._tag).toBe("Granted")
      const incarnationId = P.IncarnationId.make("readiness-next-process")
      yield* machines.connect(
        machineA,
        P.ConnectInput.make({
          machineId: machineA,
          incarnationId,
          protocolVersion: 1,
        }),
      )
      expect(
        (yield* machines.list({ after: null, limit: 10 })).machines.find(
          (machine) => machine.machineId === machineA,
        )?.readyCapabilities,
      ).toEqual([])
      expect(
        yield* Effect.flip(
          machines.reportCapabilities(machineA, {
            ...identityA,
            capabilities: ["fixture"],
          }),
        ),
      ).toMatchObject({ reason: "StaleIncarnation" })
      expect((yield* sessions.active(sessionA))?.state).toBe("Running")
    }),
  ))

it("stages large history replacements and abandons incomplete generations without losing active history", () =>
  run(
    Effect.gen(function* () {
      const { machines, sessions, execution } = yield* fixture
      yield* sessions.admit(admission(sessionA, "history-replacement"))
      const granted = yield* execution.claim(
        machineA,
        claimInput("history-replacement"),
      )
      if (granted._tag !== "Granted")
        return yield* Effect.fail("Expected granted claim")
      yield* execution.checkpoint(
        machineA,
        P.CheckpointInput.make({
          execution: granted.execution,
          operationId: P.OperationId.make("history-original"),
          firstSequence: 0,
          events: [
            {
              _tag: "History",
              message: { role: "user", text: "Do not lose this history" },
            },
          ],
        }),
      )
      const partial = P.CheckpointInput.make({
        execution: granted.execution,
        operationId: P.OperationId.make("history-partial"),
        firstSequence: 1,
        events: [
          {
            _tag: "History",
            message: {
              _tag: "HistoryReplacementChunk",
              replacementId: "old-replacement",
              chunk: 0,
              final: false,
              messages: ["uncommitted replacement"],
              environment: { partial: true },
            },
          },
        ],
      })
      yield* execution.checkpoint(machineA, partial)
      yield* execution.checkpoint(machineA, partial)
      const original = (yield* execution.snapshot(machineA, granted.execution))
        .history
      expect(original).toEqual([
        { role: "user", text: "Do not lose this history" },
      ])
      expect(
        yield* Effect.flip(
          execution.complete(
            machineA,
            P.CompleteInput.make({
              execution: granted.execution,
              operationId: P.OperationId.make("incomplete-completion"),
              outcome: { _tag: "Succeeded", result: "not complete" },
              checkpoint: { firstSequence: 2, events: [] },
            }),
          ),
        ),
      ).toMatchObject({ reason: "InvalidTransition" })
      const incarnationId = P.IncarnationId.make("replacement-process")
      yield* machines.connect(
        machineA,
        P.ConnectInput.make({
          machineId: machineA,
          incarnationId,
          protocolVersion: 1,
        }),
      )
      const resumed = yield* execution.reconcile(
        machineA,
        P.ReconcileInput.make({
          execution: granted.execution,
          incarnationId,
          operationId: P.OperationId.make("replacement-reconcile"),
          authorization: {
            _tag: "PredecessorStopped",
            evidence: "Fixture predecessor lock released",
          },
          note: "Restart",
        }),
      )
      if (resumed._tag !== "Resumed")
        return yield* Effect.fail("Expected resumed claim")
      expect(
        (yield* execution.snapshot(machineA, resumed.execution)).history,
      ).toEqual(original)
      yield* execution.checkpoint(
        machineA,
        P.CheckpointInput.make({
          execution: resumed.execution,
          operationId: P.OperationId.make("new-replacement-first"),
          firstSequence: 3,
          events: [
            {
              _tag: "History",
              message: {
                _tag: "HistoryReplacementChunk",
                replacementId: "new-replacement",
                chunk: 0,
                final: false,
                messages: [true, null, 7],
                environment: {},
              },
            },
          ],
        }),
      )
      expect(
        (yield* execution.snapshot(machineA, resumed.execution)).history,
      ).toEqual(original)
      yield* execution.checkpoint(
        machineA,
        P.CheckpointInput.make({
          execution: resumed.execution,
          operationId: P.OperationId.make("new-replacement-final"),
          firstSequence: 4,
          events: [
            {
              _tag: "History",
              message: {
                _tag: "HistoryReplacementChunk",
                replacementId: "new-replacement",
                chunk: 1,
                final: true,
                messages: ["text", { structured: [1, 2] }],
                environment: { committed: true },
              },
            },
          ],
        }),
      )
      const complete = yield* execution.snapshot(machineA, resumed.execution)
      expect(complete.history).toEqual([
        true,
        null,
        7,
        "text",
        { structured: [1, 2] },
      ])
      expect(complete.environment).toEqual({ committed: true })
    }),
  ))

it("restores all large history pages without truncation and rejects a mixed snapshot revision", () =>
  run(
    Effect.gen(function* () {
      const { sessions, execution } = yield* fixture
      yield* sessions.admit(admission(sessionA, "large-history"))
      const granted = yield* execution.claim(
        machineA,
        claimInput("large-history"),
      )
      if (granted._tag !== "Granted")
        return yield* Effect.fail("Expected granted claim")
      const message = "🎯".repeat(90_000)
      for (const sequence of [0, 1, 2]) {
        yield* execution.checkpoint(
          machineA,
          P.CheckpointInput.make({
            execution: granted.execution,
            operationId: P.OperationId.make(`large:${sequence}`),
            firstSequence: sequence,
            events: [
              {
                _tag: "History",
                message: {
                  _tag: "HistoryAppended",
                  messages: [{ sequence, text: message }],
                  environment: {},
                },
              },
            ],
          }),
        )
      }
      const first = yield* execution.snapshot(machineA, granted.execution)
      expect(first.history).toHaveLength(1)
      expect(first.next).toBe(0)
      const second = yield* execution.snapshot(machineA, granted.execution, {
        execution: granted.execution,
        after: first.next,
        expectedRevision: first.revision,
        limit: 100,
      })
      expect(second.next).toBe(1)
      const third = yield* execution.snapshot(machineA, granted.execution, {
        execution: granted.execution,
        after: second.next,
        expectedRevision: first.revision,
        limit: 100,
      })
      expect(third.next).toBe(null)
      expect([...first.history, ...second.history, ...third.history]).toEqual(
        [0, 1, 2].map((sequence) => ({ sequence, text: message })),
      )
      yield* execution.checkpoint(
        machineA,
        P.CheckpointInput.make({
          execution: granted.execution,
          operationId: P.OperationId.make("after-snapshot"),
          firstSequence: 3,
          events: [
            { _tag: "Usage", inputTokens: 1, outputTokens: 1, costUsd: 0 },
          ],
        }),
      )
      expect(
        yield* Effect.flip(
          execution.snapshot(machineA, granted.execution, {
            execution: granted.execution,
            after: first.next,
            expectedRevision: first.revision,
            limit: 100,
          }),
        ),
      ).toMatchObject({ reason: "RevisionConflict" })
    }),
  ))

it("hydrates native context and atomically projects appended/replaced history and cumulative cache usage", () =>
  run(
    Effect.gen(function* () {
      const { sessions, execution } = yield* fixture
      const sessionId = P.SessionId.make("hydrated-session")
      yield* sessions.create(
        P.CreateSessionInput.make({
          sessionId,
          threadId: P.ThreadId.make("hydrated-thread"),
          machineId: machineA,
          context: {
            history: [{ role: "user", text: "Earlier message" }],
            environment: { cwd: "/fixture" },
            system: "Fixture system",
          },
        }),
      )
      yield* sessions.admit(
        P.AdmitInput.make({
          ...admission(sessionId, "hydrated-request"),
          prompt: "Explicit current prompt",
        }),
      )
      const granted = yield* execution.claim(
        machineA,
        claimInput("hydrated-request"),
      )
      if (granted._tag !== "Granted")
        return yield* Effect.fail("Expected granted claim")
      expect(
        yield* execution.snapshot(machineA, granted.execution),
      ).toMatchObject({
        system: "Fixture system",
        environment: { cwd: "/fixture" },
        prompt: "Explicit current prompt",
        history: [{ role: "user", text: "Earlier message" }],
        promptHeld: false,
      })
      const first = P.CheckpointInput.make({
        execution: granted.execution,
        operationId: P.OperationId.make("hydrate-first"),
        firstSequence: 0,
        events: [
          {
            _tag: "History",
            message: {
              _tag: "HistoryAppended",
              messages: [{ role: "assistant", text: "New message" }],
              environment: { cwd: "/fixture/next" },
            },
          },
          {
            _tag: "Usage",
            inputTokens: 20,
            outputTokens: 5,
            costUsd: 0,
            cacheRead: 100,
            cacheWrite: 10,
            contextTokens: 30,
          },
        ],
      })
      yield* execution.checkpoint(machineA, first)
      yield* execution.checkpoint(machineA, first)
      expect(
        (yield* execution.snapshot(machineA, granted.execution)).history,
      ).toHaveLength(2)
      yield* execution.checkpoint(
        machineA,
        P.CheckpointInput.make({
          execution: granted.execution,
          operationId: P.OperationId.make("hydrate-replace"),
          firstSequence: 2,
          events: [
            {
              _tag: "History",
              message: {
                _tag: "HistoryReplaced",
                messages: [{ role: "assistant", text: "Compacted history" }],
                environment: { cwd: "/fixture/final" },
              },
            },
            {
              _tag: "Usage",
              inputTokens: 30,
              outputTokens: 8,
              costUsd: 0,
              cacheRead: 150,
              cacheWrite: 15,
              contextTokens: 25,
            },
          ],
        }),
      )
      const restored = yield* execution.snapshot(machineA, granted.execution)
      expect(restored.history).toEqual([
        { role: "assistant", text: "Compacted history" },
      ])
      expect(restored.environment).toEqual({ cwd: "/fixture/final" })
      expect(restored.promptHeld).toBe(true)
      expect(restored.usage).toEqual({
        inputTokens: 30,
        outputTokens: 8,
        costUsd: 0,
        cacheRead: 150,
        cacheWrite: 15,
        contextTokens: 25,
      })
      yield* execution.complete(
        machineA,
        P.CompleteInput.make({
          execution: granted.execution,
          operationId: P.OperationId.make("hydrate-complete"),
          outcome: { _tag: "Succeeded", result: "finished" },
          checkpoint: { firstSequence: 4, events: [] },
        }),
      )
      yield* sessions.admit(admission(sessionId, "next-hydrated-turn"))
      const next = yield* execution.claim(
        machineA,
        claimInput("next-hydrated-turn"),
      )
      if (next._tag !== "Granted")
        return yield* Effect.fail("Expected next claim")
      const nextSnapshot = yield* execution.snapshot(machineA, next.execution)
      expect(nextSnapshot.history).toEqual(restored.history)
      expect(nextSnapshot.usage.inputTokens).toBe(0)
      expect(nextSnapshot.promptHeld).toBe(false)
    }),
  ))

it("rejects stale expected machine guards after deterministic reassignment and guards replays", () =>
  run(
    Effect.gen(function* () {
      const { sessions, execution } = yield* fixture
      const pending = yield* sessions.admit({
        ...admission(sessionA, "stale-cancel"),
        expectedMachineId: machineA,
      })
      const beforeMove = yield* sessions.get(sessionA)
      const moved = yield* sessions.reassign({
        sessionId: sessionA,
        expectedMachineId: machineA,
        machineId: machineB,
        expectedRevision: beforeMove.revision,
      })
      expect(moved.machineId).toBe(machineB)
      for (const failure of [
        yield* Effect.flip(
          sessions.admit({
            ...admission(sessionA, "stale-admit"),
            expectedMachineId: machineA,
          }),
        ),
        yield* Effect.flip(
          sessions.control({
            sessionId: sessionA,
            expectedMachineId: machineA,
            operationId: P.OperationId.make("stale-control"),
            control: { _tag: "Stop", reason: "stale authority" },
          }),
        ),
        yield* Effect.flip(
          sessions.reset({
            sessionId: sessionA,
            expectedMachineId: machineA,
            successorId: P.SessionId.make("stale-successor"),
            expectedRevision: moved.revision,
            operationId: P.OperationId.make("stale-reset"),
          }),
        ),
        yield* Effect.flip(
          sessions.reassign({
            sessionId: sessionA,
            expectedMachineId: machineA,
            machineId: machineA,
            expectedRevision: moved.revision,
          }),
        ),
        yield* Effect.flip(
          sessions.cancelPending(pending.requestKey, machineA),
        ),
        yield* Effect.flip(sessions.active(sessionA, machineA)),
        yield* Effect.flip(sessions.get(sessionA, machineA)),
      ]) {
        expect(failure).toMatchObject({ reason: "WrongMachine" })
      }
      expect(
        (yield* execution.listWork(machineB, {
          incarnationId: incarnationB,
          after: null,
          limit: 10,
        })).requests.map((request) => request.requestKey),
      ).toContain(pending.requestKey)
      expect((yield* sessions.get(sessionA)).machineId).toBe(machineB)
      yield* sessions.cancelPending(pending.requestKey, machineB)
      expect(
        (yield* execution.listWork(machineB, {
          incarnationId: incarnationB,
          after: null,
          limit: 10,
        })).requests.map((request) => request.requestKey),
      ).not.toContain(pending.requestKey)
      const afterCancel = yield* sessions.get(sessionA)
      const returned = yield* sessions.reassign({
        sessionId: sessionA,
        expectedMachineId: machineB,
        machineId: machineA,
        expectedRevision: afterCancel.revision,
      })
      expect(returned.machineId).toBe(machineA)
      expect(
        yield* Effect.flip(
          sessions.cancelPending(pending.requestKey, machineB),
        ),
      ).toMatchObject({ reason: "WrongMachine" })
      yield* sessions.cancelPending(pending.requestKey, machineA)

      const admitted = yield* sessions.admit({
        ...admission(sessionB, "replay-control"),
        expectedMachineId: machineB,
      })
      const claimed = yield* execution.claim(machineB, {
        requestKey: admitted.requestKey,
        incarnationId: incarnationB,
        operationId: P.OperationId.make("claim-replay"),
      })
      if (claimed._tag !== "Granted")
        return yield* Effect.fail("Expected granted claim")
      const controlInput = P.ControlInput.make({
        sessionId: sessionB,
        expectedMachineId: machineB,
        operationId: P.OperationId.make("replay-steer"),
        control: { _tag: "Steer", text: "Steer once" },
      })
      const applied = yield* sessions.control(controlInput)
      expect(yield* sessions.control(controlInput)).toEqual(applied)
      const resolveInput = P.ResolveStoppedInput.make({
        execution: claimed.execution,
        expectedMachineId: machineB,
        operationId: P.OperationId.make("replay-resolve"),
        reason: "Fixture confirmed stop",
      })
      const resolved = yield* sessions.resolveStopped(resolveInput)
      expect(yield* sessions.resolveStopped(resolveInput)).toEqual(resolved)
      const current = yield* sessions.get(sessionB)
      const back = yield* sessions.reassign({
        sessionId: sessionB,
        expectedMachineId: machineB,
        machineId: machineA,
        expectedRevision: current.revision,
      })
      expect(back.machineId).toBe(machineA)
      expect(
        yield* sessions.admit({
          ...admission(sessionB, "replay-control"),
          expectedMachineId: machineB,
        }),
      ).toEqual(admitted)
      for (const failure of [
        yield* Effect.flip(sessions.control(controlInput)),
        yield* Effect.flip(sessions.resolveStopped(resolveInput)),
      ]) {
        expect(failure).toMatchObject({ reason: "WrongMachine" })
      }
    }),
  ))
