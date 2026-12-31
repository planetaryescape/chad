import { eq, sql } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { D1ExecutionStore, canonical, read, retryConflict } from "./D1Store.js"
import { ExecutionError, ExecutionStorageError } from "./Errors.js"
import { cronAdmissionGuard } from "./CronAdmissionD1.ts"
import * as P from "./Protocol.js"
import { Sessions } from "./Services.js"
import { initialSnapshot } from "./Snapshot.js"
import * as T from "./Tables.js"
import { executionAllowedSql } from "../import/Gate.ts"

export const sessionsD1Layer = Layer.effect(
  Sessions,
  Effect.gen(function* () {
    const store = yield* D1ExecutionStore
    const { db } = store
    const availableMachine = Effect.fn("Sessions.availableMachine")(function* (
      machineId: P.MachineId,
    ) {
      const machine = (yield* store.machine(machineId)).safe
      if (machine.revoked)
        return yield* new ExecutionError({ reason: "Forbidden" })
      return machine
    })
    const expectedMachineGuard = (
      sessionId: P.SessionId,
      expectedMachineId: P.MachineId | undefined,
    ) =>
      expectedMachineId === undefined
        ? sql`1`
        : sql`EXISTS (
          SELECT 1 FROM execution_sessions WHERE session_id = ${sessionId}
            AND machine_id = ${expectedMachineId}
        )`
    const requireExpectedMachine = Effect.fnUntraced(function* (
      session: P.Session,
      expectedMachineId: P.MachineId | undefined,
    ) {
      if (
        expectedMachineId !== undefined &&
        session.machineId !== expectedMachineId
      ) {
        return yield* new ExecutionError({ reason: "WrongMachine" })
      }
    })

    const get = Effect.fn("Sessions.get")(function* (
      sessionId: P.SessionId,
      expectedMachineId?: P.MachineId,
    ) {
      const session = yield* store.session(sessionId)
      yield* requireExpectedMachine(session, expectedMachineId)
      return session
    })

    const active = Effect.fn("Sessions.active")(function* (
      sessionId: P.SessionId,
      expectedMachineId?: P.MachineId,
    ) {
      const attempt = yield* store.unresolved(sessionId)
      if (expectedMachineId !== undefined) {
        const session = yield* store.session(sessionId)
        yield* requireExpectedMachine(session, expectedMachineId)
        if (
          attempt !== null &&
          attempt.execution.machine.machineId !== expectedMachineId
        ) {
          return yield* new ExecutionError({ reason: "WrongMachine" })
        }
      }
      return attempt
    })

    const resolveStopped = Effect.fn("Sessions.resolveStopped")(function* (
      input: P.ResolveStoppedInput,
    ) {
      const expectedMachineId = input.expectedMachineId
      if (expectedMachineId !== undefined) {
        if (input.execution.machine.machineId !== expectedMachineId) {
          return yield* new ExecutionError({ reason: "WrongMachine" })
        }
        const initial = yield* store.session(input.execution.sessionId)
        yield* requireExpectedMachine(initial, expectedMachineId)
      }
      const replayed = yield* store.replay(
        input.execution.sessionId,
        input.operationId,
        "resolveStopped",
        input,
        P.Attempt,
      )
      if (replayed !== null) {
        if (expectedMachineId !== undefined) {
          const current = yield* store.session(input.execution.sessionId)
          yield* requireExpectedMachine(current, expectedMachineId)
        }
        return replayed
      }
      const active = yield* store.attempt(input.execution)
      if (active.state !== "Running" && active.state !== "Interrupted") {
        return yield* new ExecutionError({ reason: "InvalidTransition" })
      }
      const current = yield* store.session(input.execution.sessionId)
      yield* requireExpectedMachine(current, expectedMachineId)
      const outcome = P.TurnOutcome.cases.Stopped.make({ reason: input.reason })
      const result = P.Attempt.make({ ...active, state: "Finished", outcome })
      yield* store.commit(
        current,
        [
          sql`UPDATE execution_attempts SET state = 'Finished', outcome = ${canonical(outcome)}
        WHERE attempt_id = ${input.execution.attemptId}`,
          sql`UPDATE execution_requests SET state = 'Finished' WHERE request_key = ${input.execution.requestKey}`,
          store.record(
            current.sessionId,
            input.operationId,
            "resolveStopped",
            input,
            result,
          ),
        ],
        undefined,
        expectedMachineGuard(current.sessionId, expectedMachineId),
      )
      return result
    }, retryConflict)

    const create = Effect.fn("Sessions.create")(function* (
      input: P.CreateSessionInput,
    ) {
      yield* availableMachine(input.machineId)
      const existing = yield* store
        .session(input.sessionId)
        .pipe(
          Effect.catchTag("ExecutionError", (error) =>
            error.reason === "NotFound"
              ? Effect.succeed(null)
              : Effect.fail(error),
          ),
        )
      if (existing === null) {
        yield* store.atomic([
          sql`INSERT INTO execution_guards (key, valid)
            VALUES (3, CASE WHEN ${executionAllowedSql}
              OR EXISTS (SELECT 1 FROM execution_sessions WHERE session_id = ${input.sessionId})
              THEN 1 ELSE NULL END)`,
          sql`DELETE FROM execution_guards WHERE key = 3`,
          sql`INSERT INTO execution_sessions (session_id,thread_id,machine_id,snapshot)
            VALUES (${input.sessionId},${input.threadId},${input.machineId},
              ${canonical(initialSnapshot(input.context))})
            ON CONFLICT DO NOTHING`,
        ])
      }
      const saved = yield* store.session(input.sessionId)
      if (
        saved.threadId !== input.threadId ||
        saved.machineId !== input.machineId
      ) {
        return yield* new ExecutionError({ reason: "RequestConflict" })
      }
      return saved
    })

    const admit = Effect.fn("Sessions.admit")(function* (input: P.AdmitInput) {
      if (input.payload._tag === "Command")
        return yield* new ExecutionError({ reason: "Forbidden" })
      const existing = yield* read(() =>
        db
          .select()
          .from(T.requests)
          .where(eq(T.requests.requestKey, input.requestKey))
          .limit(1),
      )
      if (existing[0] !== undefined) {
        const saved = yield* store.request(input.requestKey)
        if (
          saved.work.sessionId !== input.sessionId ||
          saved.work.turnId !== input.turnId ||
          saved.prompt !== (input.prompt ?? null) ||
          canonical(saved.work.payload) !== canonical(input.payload)
        ) {
          return yield* new ExecutionError({ reason: "RequestConflict" })
        }
        return saved.work
      }
      const current = yield* store.session(input.sessionId)
      if (current.ended)
        return yield* new ExecutionError({ reason: "SessionEnded" })
      yield* requireExpectedMachine(current, input.expectedMachineId)
      const cronGuard = yield* cronAdmissionGuard(current, input.payload)
      const assigned =
        input.expectedMachineId === undefined
          ? sql`1`
          : sql`EXISTS (
          SELECT 1 FROM execution_sessions WHERE session_id = ${input.sessionId}
            AND machine_id = ${input.expectedMachineId}
        )`
      if (cronGuard !== null) {
        const allowed = yield* read(() =>
          db.get<{ allowed: number }>(
            sql`SELECT CASE WHEN ${cronGuard} THEN 1 ELSE 0 END AS allowed`,
          ),
        )
        if (allowed?.allowed !== 1)
          return yield* new ExecutionStorageError({ reason: "Unavailable" })
      }
      const now = yield* store.runtime.now
      const work = P.WorkRequest.make({
        sessionId: input.sessionId,
        requestKey: input.requestKey,
        turnId: input.turnId,
        payload: input.payload,
        createdAt: now,
      })
      yield* store.commit(
        current,
        [
          sql`INSERT INTO execution_requests (request_key,session_id,turn_id,payload,prompt,state,created_at,admission_sequence)
        VALUES (${input.requestKey},${input.sessionId},${input.turnId},${canonical(input.payload)},${input.prompt ?? null},
        'Pending',${now},${current.revision + 1})`,
        ],
        undefined,
        sql`${assigned} AND ${cronGuard ?? sql`1`}`,
      )
      return work
    }, retryConflict)

    const reassign = Effect.fn("Sessions.reassign")(function* (
      input: P.ReassignInput,
    ) {
      const current = yield* store.session(input.sessionId)
      yield* requireExpectedMachine(current, input.expectedMachineId)
      if (current.revision !== input.expectedRevision)
        return yield* new ExecutionError({ reason: "RevisionConflict" })
      if (current.ended)
        return yield* new ExecutionError({ reason: "SessionEnded" })
      if ((yield* store.unresolvedThread(current)) !== null)
        return yield* new ExecutionError({ reason: "UnresolvedAttempt" })
      const settledCron = sql`NOT EXISTS (
        SELECT 1 FROM execution_requests AS request
        INNER JOIN execution_sessions AS owner ON owner.session_id = request.session_id
        WHERE owner.thread_id = ${current.threadId} AND request.state IN ('Pending','Claimed')
          AND json_extract(request.payload, '$._tag') = 'Plugin'
          AND json_extract(request.payload, '$.plugin') = 'cron'
      )`
      const settled = yield* read(() =>
        db.get<{ allowed: number }>(
          sql`SELECT CASE WHEN ${settledCron} THEN 1 ELSE 0 END AS allowed`,
        ),
      )
      if (settled?.allowed !== 1)
        return yield* new ExecutionError({ reason: "UnresolvedAttempt" })
      yield* availableMachine(input.machineId)
      yield* store.commit(
        current,
        [
          sql`UPDATE execution_sessions SET machine_id = ${input.machineId} WHERE session_id = ${input.sessionId}`,
        ],
        undefined,
        sql`EXISTS (SELECT 1 FROM execution_machines WHERE machine_id = ${input.machineId} AND revoked = 0)
          AND ${settledCron}
          AND ${expectedMachineGuard(current.sessionId, input.expectedMachineId)}`,
      )
      return P.Session.make({
        ...current,
        machineId: input.machineId,
        revision: current.revision + 1,
      })
    })

    const control = Effect.fn("Sessions.control")(function* (
      input: P.ControlInput,
    ) {
      const expectedMachineId = input.expectedMachineId
      const initial =
        expectedMachineId === undefined
          ? undefined
          : yield* store.session(input.sessionId)
      if (initial !== undefined) {
        yield* requireExpectedMachine(initial, expectedMachineId)
      }
      const replayed = yield* store.replay(
        input.sessionId,
        input.operationId,
        "control",
        input,
        P.Control,
      )
      if (replayed !== null) {
        if (expectedMachineId !== undefined) {
          const current = yield* store.session(input.sessionId)
          yield* requireExpectedMachine(current, expectedMachineId)
        }
        return replayed
      }
      const current = initial ?? (yield* store.session(input.sessionId))
      yield* requireExpectedMachine(current, expectedMachineId)
      const active = yield* store.unresolved(input.sessionId)
      if (active === null)
        return yield* new ExecutionError({ reason: "InvalidTransition" })
      const result = P.Control.make({
        operationId: input.operationId,
        execution: active.execution,
        control: input.control,
        acknowledged: false,
      })
      yield* store.commit(
        current,
        [
          sql`INSERT INTO execution_controls (session_id,operation_id,attempt_id,control,admission_sequence)
        VALUES (${input.sessionId},${input.operationId},${active.execution.attemptId},
        ${canonical(input.control)},${current.revision + 1})`,
          store.record(
            input.sessionId,
            input.operationId,
            "control",
            input,
            result,
          ),
        ],
        undefined,
        expectedMachineGuard(current.sessionId, expectedMachineId),
      )
      return result
    }, retryConflict)

    const requestMachine = Effect.fn("Sessions.requestMachine")(function* (
      requestKey: P.RequestKey,
    ) {
      const request = yield* store.request(requestKey)
      const session = yield* store.session(request.work.sessionId)
      return session.machineId
    })

    const cancelPending = Effect.fn("Sessions.cancelPending")(function* (
      requestKey: P.RequestKey,
      expectedMachineId?: P.MachineId,
    ) {
      const request = yield* store.request(requestKey)
      let guarded: P.Session | undefined
      if (expectedMachineId !== undefined) {
        guarded = yield* store.session(request.work.sessionId)
        yield* requireExpectedMachine(guarded, expectedMachineId)
      }
      if (request.state === "Cancelled") return
      if (request.state !== "Pending")
        return yield* new ExecutionError({ reason: "InvalidTransition" })
      const current = guarded ?? (yield* store.session(request.work.sessionId))
      yield* requireExpectedMachine(current, expectedMachineId)
      yield* store.commit(
        current,
        [
          sql`UPDATE execution_requests SET state = 'Cancelled' WHERE request_key = ${requestKey}`,
        ],
        undefined,
        expectedMachineGuard(current.sessionId, expectedMachineId),
      )
    })

    const reset = Effect.fn("Sessions.reset")(function* (input: P.ResetInput) {
      const expectedMachineId = input.expectedMachineId
      const initial =
        expectedMachineId === undefined
          ? undefined
          : yield* store.session(input.sessionId)
      if (initial !== undefined) {
        yield* requireExpectedMachine(initial, expectedMachineId)
      }
      const replayed = yield* store.replay(
        input.sessionId,
        input.operationId,
        "reset",
        input,
        P.Session,
      )
      if (replayed !== null) {
        if (expectedMachineId !== undefined) {
          const current = yield* store.session(input.sessionId)
          yield* requireExpectedMachine(current, expectedMachineId)
        }
        return replayed
      }
      const current = initial ?? (yield* store.session(input.sessionId))
      yield* requireExpectedMachine(current, expectedMachineId)
      if (current.revision !== input.expectedRevision)
        return yield* new ExecutionError({ reason: "RevisionConflict" })
      if (current.ended)
        return yield* new ExecutionError({ reason: "SessionEnded" })
      if (current.sessionId === input.successorId)
        return yield* new ExecutionError({ reason: "RequestConflict" })
      const active = yield* store.unresolved(current.sessionId)
      const next = P.Session.make({
        sessionId: input.successorId,
        threadId: current.threadId,
        machineId: current.machineId,
        revision: 0,
        ended: false,
        successorId: null,
      })
      const writes = [
        sql`UPDATE execution_sessions SET ended = 1, successor_id = ${next.sessionId} WHERE session_id = ${current.sessionId}`,
        sql`UPDATE execution_requests SET state = 'Cancelled' WHERE session_id = ${current.sessionId} AND state = 'Pending'`,
        sql`INSERT INTO execution_sessions (session_id,thread_id,machine_id,snapshot)
        VALUES (${next.sessionId},${next.threadId},${next.machineId},
          ${canonical({
            ...initialSnapshot(),
            reset: P.ResetContext.make({
              previousSessionId: current.sessionId,
              operationId: input.operationId,
            }),
          })})`,
        store.record(input.sessionId, input.operationId, "reset", input, next),
      ]
      if (active !== null) {
        writes.push(sql`INSERT INTO execution_controls (session_id,operation_id,attempt_id,control,admission_sequence)
        VALUES (${input.sessionId},${input.operationId},${active.execution.attemptId},
        ${canonical({ _tag: "Stop", reason: "Session reset" })},${current.revision + 1})`)
      }
      yield* store.commit(
        current,
        writes,
        undefined,
        expectedMachineGuard(current.sessionId, expectedMachineId),
      )
      return next
    })

    return Sessions.of({
      active,
      resolveStopped,
      create,
      get,
      admit,
      reassign,
      control,
      cancelPending,
      requestMachine,
      reset,
    })
  }),
)
