import { env } from "cloudflare:workers"
import { Effect, Layer, Ref, Schema } from "effect"
import { expect, it } from "vitest"
import {
  Authentication,
  AuthenticationError,
} from "../src/auth/Authentication.ts"
import { layerD1 } from "../src/execution/D1.ts"
import { D1ExecutionStore } from "../src/execution/D1Store.ts"
import * as P from "../src/execution/Protocol.ts"
import {
  Execution,
  ExecutionRuntime,
  Machines,
  Sessions,
} from "../src/execution/Services.ts"
import { TaskState, taskStateLayer } from "../src/execution/TaskState.ts"
import { makeTaskStateHandler } from "../src/execution/TaskStateHttp.ts"
import { D1Binding } from "../src/storage/D1.ts"

const machineId = P.MachineId.make("task-machine")
const otherMachine = P.MachineId.make("other-machine")
const sessionId = P.SessionId.make("task-session")
const identity = P.MachineIdentity.make({
  machineId,
  incarnationId: P.IncarnationId.make("task-process"),
})
const layer = Layer.mergeAll(
  layerD1,
  taskStateLayer.pipe(Layer.provide(D1ExecutionStore.layer)),
)
const run = <A, E>(
  program: Effect.Effect<A, E, Machines | Sessions | Execution | TaskState>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sequence = yield* Ref.make(0)
      return yield* program.pipe(
        Effect.provide(layer),
        Effect.provideService(D1Binding, env.DB),
        Effect.provideService(ExecutionRuntime, {
          now: Effect.succeed(1000),
          nextAttemptId: Ref.updateAndGet(sequence, (n) => n + 1).pipe(
            Effect.map((n) => P.AttemptId.make(`task-attempt-${n}`)),
          ),
        }),
      )
    }),
  )

const fixture = Effect.gen(function* () {
  const machines = yield* Machines
  const sessions = yield* Sessions
  const execution = yield* Execution
  const tasks = yield* TaskState
  for (const id of [machineId, otherMachine]) {
    yield* machines.register({
      machineId: id,
      name: id,
      capabilities: [],
      credentialHash: "fixture",
    })
    yield* machines.connect(id, {
      machineId: id,
      incarnationId: identity.incarnationId,
      protocolVersion: 1,
    })
  }
  yield* sessions.create({
    sessionId,
    machineId,
    threadId: P.ThreadId.make("task-thread"),
  })
  const claim = Effect.fnUntraced(function* (key: string) {
    const requestKey = P.RequestKey.make(key)
    yield* sessions.admit({
      sessionId,
      requestKey,
      turnId: P.TurnId.make(key),
      payload: { _tag: "Message", text: key, source: "fixture" },
    })
    const result = yield* execution.claim(machineId, {
      requestKey,
      incarnationId: identity.incarnationId,
      operationId: P.OperationId.make(`claim-${key}`),
    })
    if (result._tag !== "Granted")
      return yield* Effect.fail("Expected granted claim")
    return result.execution
  })
  const update = (
    taskRevision: number,
    values: ReadonlyArray<{ readonly id: string; readonly kind: string }>,
  ) =>
    tasks.update(machineId, {
      identity,
      sessionId,
      taskRevision,
      tasks: values,
    })
  return { machines, sessions, execution, tasks, claim, update }
})

it("persists idle completion after AttemptFinished, deduplicates revisions, and fences delayed Context task projections", () =>
  run(
    Effect.gen(function* () {
      const { execution, claim, update } = yield* fixture
      const active = yield* claim("first")
      const native = {
        version: 1,
        sourceSessionId: sessionId,
        chunks: { chunk: "preserve" },
        generation: 4,
        fingerprint: "fingerprint",
        lastMessageId: "message",
        target: { channel: "original" },
        tasks: [{ id: "job", kind: "background" }],
        taskRevision: 1,
        producerIncarnation: identity.incarnationId,
      }
      yield* execution.checkpoint(machineId, {
        execution: active,
        operationId: P.OperationId.make("initial-context"),
        firstSequence: 0,
        events: [
          { _tag: "Context", update: { _tag: "NativeState", value: native } },
        ],
      })
      yield* execution.complete(machineId, {
        execution: active,
        operationId: P.OperationId.make("finished"),
        outcome: { _tag: "Succeeded", result: null },
        checkpoint: { firstSequence: 1, events: [] },
      })
      expect((yield* execution.getAttempt(machineId, active)).state).toBe(
        "Finished",
      )
      expect(yield* update(2, [])).toEqual({ applied: true, taskRevision: 2 })
      expect(yield* update(2, [])).toEqual({ applied: false, taskRevision: 2 })
      expect(yield* update(1, native.tasks)).toEqual({
        applied: false,
        taskRevision: 2,
      })
      expect(yield* Effect.flip(update(2, native.tasks))).toMatchObject({
        reason: "RequestConflict",
      })
      expect(
        (yield* execution.snapshot(machineId, active)).nativeState,
      ).toEqual({
        ...native,
        tasks: [],
        taskRevision: 2,
      })
      const next = yield* claim("second")
      for (const [index, value] of [
        { ...native, generation: 5 },
        { ...native, taskRevision: 2, generation: 6 },
        {
          ...native,
          producerIncarnation: "predecessor",
          taskRevision: 100,
          generation: 7,
        },
        {
          ...native,
          taskRevision: undefined,
          producerIncarnation: undefined,
          generation: 8,
        },
      ].entries()) {
        const json = yield* Schema.decodeUnknownEffect(Schema.Json)(
          JSON.parse(JSON.stringify(value)),
        )
        yield* execution.checkpoint(machineId, {
          execution: next,
          operationId: P.OperationId.make(`delayed-${index}`),
          firstSequence: index,
          events: [
            { _tag: "Context", update: { _tag: "NativeState", value: json } },
          ],
        })
        expect(
          (yield* execution.snapshot(machineId, next)).nativeState,
        ).toMatchObject({
          tasks: [],
          taskRevision: 2,
          producerIncarnation: identity.incarnationId,
          generation: index + 5,
        })
      }
      const results = yield* Effect.all(
        [update(3, [{ id: "new", kind: "background" }]), update(4, [])],
        { concurrency: 2 },
      )
      expect(results.some((result) => result.applied)).toBe(true)
      expect(
        (yield* execution.snapshot(machineId, next)).nativeState,
      ).toMatchObject({
        tasks: [],
        taskRevision: 4,
        generation: 8,
        chunks: native.chunks,
        target: native.target,
      })
      yield* execution.checkpoint(machineId, {
        execution: next,
        operationId: P.OperationId.make("newer-context"),
        firstSequence: 4,
        events: [
          {
            _tag: "Context",
            update: {
              _tag: "NativeState",
              value: { ...native, taskRevision: 5, generation: 9 },
            },
          },
        ],
      })
      expect((yield* execution.snapshot(machineId, next)).nativeState).toEqual({
        ...native,
        taskRevision: 5,
        generation: 9,
      })
      expect(yield* update(6, [])).toEqual({ applied: true, taskRevision: 6 })
    }),
  ))

it("rejects foreign, stale, revoked and ended producers, permits a new current incarnation, and atomically holds writes under the import gate", () =>
  run(
    Effect.gen(function* () {
      const { machines, sessions, tasks, update } = yield* fixture
      yield* update(10, [{ id: "old", kind: "background" }])
      const input = { identity, sessionId, taskRevision: 11, tasks: [] }
      expect(
        yield* Effect.flip(tasks.update(otherMachine, input)),
      ).toMatchObject({
        reason: "WrongMachine",
      })
      expect(
        yield* Effect.flip(
          tasks.update(otherMachine, {
            ...input,
            identity: { ...identity, machineId: otherMachine },
          }),
        ),
      ).toMatchObject({ reason: "WrongMachine" })
      const successor = {
        machineId,
        incarnationId: P.IncarnationId.make("successor-process"),
      }
      yield* machines.connect(machineId, { ...successor, protocolVersion: 1 })
      expect(yield* Effect.flip(update(12, []))).toMatchObject({
        reason: "StaleIncarnation",
      })
      expect(
        yield* tasks.update(machineId, {
          ...input,
          identity: successor,
          taskRevision: 0,
        }),
      ).toEqual({ applied: true, taskRevision: 0 })
      yield* Effect.promise(() =>
        env.DB.prepare(
          "INSERT INTO import_gate (id,workspace_id,import_id,source_digest,plan_digest,phase,revision,receipt_id) VALUES (1,'workspace','import',?,?,'Staging',1,NULL)",
        )
          .bind("a".repeat(64), "b".repeat(64))
          .run(),
      )
      const before = yield* sessions.get(sessionId)
      expect(
        yield* Effect.flip(
          tasks.update(machineId, {
            ...input,
            identity: successor,
            taskRevision: 1,
          }),
        ),
      ).toMatchObject({ _tag: "ExecutionStorageError", reason: "Unavailable" })
      expect(yield* sessions.get(sessionId)).toEqual(before)
      yield* Effect.promise(() =>
        env.DB.prepare("DELETE FROM import_gate").run(),
      )
      yield* sessions.reset({
        sessionId,
        successorId: P.SessionId.make("reset-successor"),
        expectedRevision: before.revision,
        operationId: P.OperationId.make("reset"),
      })
      expect(
        yield* Effect.flip(
          tasks.update(machineId, {
            ...input,
            identity: successor,
          }),
        ),
      ).toMatchObject({ reason: "SessionEnded" })
      yield* machines.revoke(machineId)
      expect(
        yield* Effect.flip(
          tasks.update(machineId, {
            ...input,
            identity: successor,
          }),
        ),
      ).toMatchObject({ reason: "Forbidden" })
    }),
  ))

it("bounds the authenticated task HTTP body, task count and task fields", () =>
  run(
    Effect.gen(function* () {
      yield* fixture
      const authentication = Authentication.of({
        machine: () => Effect.succeed({ _tag: "Machine", machineId }),
        owner: () =>
          Effect.fail(new AuthenticationError({ reason: "forbidden" })),
        dashboard: () =>
          Effect.fail(new AuthenticationError({ reason: "forbidden" })),
      })
      const handler = yield* makeTaskStateHandler.pipe(
        Effect.provideService(Authentication, authentication),
      )
      const call = (body: unknown) =>
        handler(
          new Request("https://chad.example/api/execution/tasks", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: "Bearer fixture",
            },
            body: JSON.stringify(body),
          }),
        )
      const input = {
        identity,
        sessionId,
        taskRevision: 1,
        tasks: [{ id: "job", kind: "background" }],
      }
      expect((yield* call(input))?.status).toBe(200)
      expect(
        (yield* call({
          ...input,
          tasks: Array.from({ length: 1025 }, () => input.tasks[0]),
        }))?.status,
      ).toBe(400)
      expect(
        (yield* call({
          ...input,
          tasks: [{ id: "x".repeat(257), kind: "background" }],
        }))?.status,
      ).toBe(400)
      expect(
        (yield* call({
          ...input,
          tasks: [{ id: "job", kind: "x".repeat(257) }],
        }))?.status,
      ).toBe(400)
      expect(
        (yield* call({ ...input, padding: "x".repeat(512 * 1024) }))?.status,
      ).toBe(413)
    }),
  ))
