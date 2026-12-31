import { and, asc, eq, gt, sql } from "drizzle-orm"
import { Effect, Layer, Schema } from "effect"
import {
  D1ExecutionStore,
  canonical,
  parse,
  parseJson,
  read,
  retryConflict,
} from "./D1Store.js"
import { ExecutionError } from "./Errors.js"
import * as P from "./Protocol.js"
import { Execution } from "./Services.js"
import { emptyUsage, reduceSnapshot, SnapshotState } from "./Snapshot.js"
import * as T from "./Tables.js"
import * as TurnDetails from "./TurnDetails.ts"
import * as CommandCompletion from "./CommandCompletion.ts"

export const executionD1Layer = Layer.effect(
  Execution,
  Effect.gen(function* () {
    const store = yield* D1ExecutionStore
    const { db } = store

    const assertAssignment = Effect.fn("Execution.assertAssignment")(function* (
      principal: P.MachineId,
      current: P.Session,
    ) {
      if (current.machineId !== principal)
        return yield* new ExecutionError({ reason: "WrongMachine" })
    })

    const bound = Effect.fn("Execution.bound")(function* (limit: number) {
      return yield* Schema.decodeUnknownEffect(P.PageSize)(limit).pipe(
        Effect.mapError(() => new ExecutionError({ reason: "InvalidInput" })),
      )
    })

    const listWork = Effect.fn("Execution.listWork")(function* (
      principal: P.MachineId,
      input: P.ListWorkInput,
    ) {
      yield* store.authorize(principal, {
        machineId: principal,
        incarnationId: input.incarnationId,
      })
      const limit = yield* bound(input.limit)
      const rows = yield* read(() =>
        db
          .select({
            sessionId: T.requests.sessionId,
            requestKey: T.requests.requestKey,
            turnId: T.requests.turnId,
            payload: T.requests.payload,
            createdAt: T.requests.createdAt,
          })
          .from(T.requests)
          .innerJoin(T.sessions, eq(T.sessions.sessionId, T.requests.sessionId))
          .innerJoin(T.machines, eq(T.machines.machineId, T.sessions.machineId))
          .where(
            and(
              eq(T.sessions.machineId, principal),
              eq(T.sessions.ended, false),
              eq(T.requests.state, "Pending"),
              eq(T.machines.revoked, false),
              eq(T.machines.draining, false),
              eq(T.machines.incarnationId, input.incarnationId),
              input.after === null
                ? undefined
                : sql`(
          ${T.requests.createdAt},${T.requests.admissionSequence},${T.requests.requestKey}
        ) > (
          SELECT created_at,admission_sequence,request_key FROM execution_requests WHERE request_key = ${input.after}
        )`,
              sql`NOT EXISTS (
          SELECT 1 FROM execution_attempts a JOIN execution_sessions s ON s.session_id = a.session_id
          WHERE s.thread_id = ${T.sessions.threadId} AND a.state IN ('Running','Interrupted')
        )`,
            ),
          )
          .orderBy(
            asc(T.requests.createdAt),
            asc(T.requests.admissionSequence),
            asc(T.requests.requestKey),
          )
          .limit(limit + 1),
      )
      const requests = yield* Effect.forEach(
        rows.slice(0, limit),
        Effect.fnUntraced(function* (row) {
          const payload = yield* parseJson(P.RequestPayload, row.payload)
          return yield* parse(P.WorkRequest, { ...row, payload })
        }),
      )
      let next: P.RequestKey | null = null
      if (rows.length > limit) next = requests.at(-1)?.requestKey ?? null
      return { requests, next }
    })

    const claim = Effect.fn("Execution.claim")(function* (
      principal: P.MachineId,
      input: P.ClaimInput,
    ) {
      const identity = P.MachineIdentity.make({
        machineId: principal,
        incarnationId: input.incarnationId,
      })
      const machine = yield* store.authorize(principal, identity)
      const request = yield* store.request(input.requestKey)
      const current = yield* store.session(request.work.sessionId)
      yield* assertAssignment(principal, current)
      const replayed = yield* store.replay(
        current.sessionId,
        input.operationId,
        "claim",
        input,
        P.ClaimResult,
      )
      if (replayed !== null) return replayed
      if (request.state === "Finished") {
        const rows = yield* read(() =>
          db
            .select()
            .from(T.attempts)
            .where(
              and(
                eq(T.attempts.requestKey, input.requestKey),
                eq(T.attempts.state, "Finished"),
              ),
            )
            .limit(1),
        )
        if (rows[0] === undefined)
          return yield* new ExecutionError({ reason: "AttemptConflict" })
        const done = yield* store.attemptRow(rows[0])
        if (done.outcome === null)
          return yield* new ExecutionError({ reason: "AttemptConflict" })
        return P.ClaimResult.cases.AlreadyFinished.make({
          outcome: done.outcome,
        })
      }
      if (current.ended)
        return yield* new ExecutionError({ reason: "SessionEnded" })
      if (machine.draining)
        return yield* new ExecutionError({ reason: "MachineDraining" })
      if ((yield* store.unresolvedThread(current)) !== null)
        return yield* new ExecutionError({ reason: "UnresolvedAttempt" })
      if (request.state !== "Pending")
        return yield* new ExecutionError({ reason: "AttemptConflict" })
      const first = yield* read(() =>
        db
          .select({ requestKey: T.requests.requestKey })
          .from(T.requests)
          .where(
            and(
              eq(T.requests.sessionId, current.sessionId),
              eq(T.requests.state, "Pending"),
            ),
          )
          .orderBy(
            asc(T.requests.admissionSequence),
            asc(T.requests.requestKey),
          )
          .limit(1),
      )
      if (first[0]?.requestKey !== input.requestKey)
        return yield* new ExecutionError({ reason: "AttemptConflict" })
      if (
        request.work.payload._tag === "Plugin" &&
        (!machine.capabilities.includes(request.work.payload.plugin) ||
          !machine.readyCapabilities.includes(request.work.payload.plugin))
      ) {
        return yield* new ExecutionError({ reason: "UnavailableCapability" })
      }
      const attemptId = yield* store.runtime.nextAttemptId
      const now = yield* store.runtime.now
      const execution = P.ExecutionRef.make({
        sessionId: current.sessionId,
        requestKey: input.requestKey,
        turnId: request.work.turnId,
        attemptId,
        machine: identity,
      })
      const result = P.ClaimResult.cases.Granted.make({
        execution,
        request: request.work,
      })
      const previousSnapshot = yield* store.snapshotState(current.sessionId)
      const continuing =
        previousSnapshot.turnId === execution.turnId && previousSnapshot.resumed
      const nextSnapshot = {
        ...previousSnapshot,
        history: [],
        historyLength:
          previousSnapshot.historyLength ?? previousSnapshot.history.length,
        turnId: execution.turnId,
        usage: continuing ? previousSnapshot.usage : emptyUsage,
        promptHeld: continuing ? previousSnapshot.promptHeld : false,
        resumed: continuing,
        pendingReplacement: null,
      }
      yield* store.commit(
        current,
        [
          sql`INSERT INTO execution_attempts
        (attempt_id,session_id,request_key,turn_id,machine_id,incarnation_id,claim_operation_id,state,created_at)
        VALUES (${attemptId},${current.sessionId},${input.requestKey},${execution.turnId},
        ${principal},${input.incarnationId},${input.operationId},'Running',${now})`,
          sql`UPDATE execution_requests SET state = 'Claimed' WHERE request_key = ${input.requestKey}`,
          store.record(
            current.sessionId,
            input.operationId,
            "claim",
            input,
            result,
          ),
          store.snapshotWrite(current.sessionId, nextSnapshot),
          ...store.historyWrites(
            current.sessionId,
            previousSnapshot.history.length === 0
              ? []
              : [
                  {
                    _tag: "Replace",
                    generation: previousSnapshot.generation ?? "initial",
                    firstSequence: 0,
                    messages: previousSnapshot.history,
                  },
                ],
          ),
          ...store.historyWrites(
            current.sessionId,
            previousSnapshot.pendingReplacement == null
              ? []
              : [
                  {
                    _tag: "Replace",
                    generation: `replacement:${previousSnapshot.pendingReplacement.replacementId}`,
                    firstSequence: 0,
                    messages: [],
                  },
                ],
          ),
        ],
        identity,
        request.work.payload._tag === "Plugin"
          ? sql`EXISTS (
          SELECT 1 FROM execution_machines,
            json_each(execution_machines.capabilities) AS approved,
            json_each(execution_machines.ready_capabilities) AS ready
          WHERE machine_id = ${principal} AND draining = 0
            AND approved.value = ${request.work.payload.plugin}
            AND ready.value = ${request.work.payload.plugin}
        )`
          : sql`EXISTS (
          SELECT 1 FROM execution_machines WHERE machine_id = ${principal} AND draining = 0
        )`,
      )
      return result
    }, retryConflict)

    const getAttempt = Effect.fn("Execution.getAttempt")(function* (
      principal: P.MachineId,
      execution: P.ExecutionRef,
    ) {
      yield* store.authorize(principal, execution.machine)
      return yield* store.attempt(execution)
    })

    const listAttempts = Effect.fn("Execution.listAttempts")(function* (
      principal: P.MachineId,
      input: P.ListAttemptsInput,
    ) {
      yield* store.authorize(principal, {
        machineId: principal,
        incarnationId: input.incarnationId,
      })
      const limit = yield* bound(input.limit)
      const rows = yield* read(() =>
        db
          .select({ attempt: T.attempts })
          .from(T.attempts)
          .innerJoin(T.machines, eq(T.machines.machineId, T.attempts.machineId))
          .where(
            and(
              eq(T.attempts.machineId, principal),
              eq(T.machines.revoked, false),
              eq(T.machines.incarnationId, input.incarnationId),
              sql`${T.attempts.state} IN ('Running','Interrupted')`,
              input.after === null
                ? undefined
                : gt(T.attempts.attemptId, input.after),
            ),
          )
          .orderBy(asc(T.attempts.attemptId))
          .limit(limit + 1),
      )
      const attempts = yield* Effect.forEach(rows.slice(0, limit), (row) =>
        store.attemptRow(row.attempt),
      )
      let next: P.AttemptId | null = null
      if (rows.length > limit)
        next = attempts.at(-1)?.execution.attemptId ?? null
      return { attempts, next }
    })

    const snapshot = Effect.fn("Execution.snapshot")(function* (
      principal: P.MachineId,
      execution: P.ExecutionRef,
      page: P.SnapshotInput = {
        execution,
        after: null,
        expectedRevision: null,
        limit: 100,
      },
    ) {
      if (canonical(page.execution) !== canonical(execution)) {
        return yield* new ExecutionError({ reason: "AttemptConflict" })
      }
      const limit = yield* bound(page.limit)
      if (page.after !== null && page.expectedRevision === null) {
        return yield* new ExecutionError({ reason: "InvalidInput" })
      }
      yield* store.authorize(principal, execution.machine)
      const rows = yield* read(() =>
        db
          .select({
            attempt: T.attempts,
            snapshot: T.sessions.snapshot,
            prompt: T.requests.prompt,
            payload: T.requests.payload,
            revision: T.sessions.revision,
            threadId: T.sessions.threadId,
            startedAt: sql<number | null>`COALESCE(
              (SELECT started_at FROM execution_turn_details
               WHERE request_key = ${T.requests.requestKey}),
              (SELECT MIN(created_at) FROM execution_attempts
               WHERE request_key = ${T.requests.requestKey})
            )`,
          })
          .from(T.attempts)
          .innerJoin(T.sessions, eq(T.sessions.sessionId, T.attempts.sessionId))
          .innerJoin(
            T.requests,
            eq(T.requests.requestKey, T.attempts.requestKey),
          )
          .innerJoin(T.machines, eq(T.machines.machineId, T.attempts.machineId))
          .where(
            and(
              eq(T.attempts.attemptId, execution.attemptId),
              eq(T.machines.revoked, false),
              eq(T.machines.incarnationId, execution.machine.incarnationId),
            ),
          )
          .limit(1),
      )
      const row = rows[0]
      if (row === undefined)
        return yield* new ExecutionError({ reason: "NotFound" })
      const active = yield* store.attemptRow(row.attempt)
      if (canonical(active.execution) !== canonical(execution))
        return yield* new ExecutionError({ reason: "AttemptConflict" })
      const state = yield* parseJson(SnapshotState, row.snapshot)
      if (
        page.expectedRevision !== null &&
        page.expectedRevision !== row.revision
      ) {
        return yield* new ExecutionError({ reason: "RevisionConflict" })
      }
      if (state.turnId !== execution.turnId)
        return yield* new ExecutionError({ reason: "AttemptConflict" })
      const payload = yield* parseJson(P.RequestPayload, row.payload)
      const prompt =
        row.prompt ??
        P.RequestPayload.match(payload, {
          Message: (message) => message.text,
          Plugin: (plugin) => canonical(plugin.input),
          Command: () => "",
        })
      const after = page.after ?? -1
      const historyLength = state.historyLength ?? state.history.length
      if (after >= historyLength)
        return yield* new ExecutionError({ reason: "InvalidInput" })
      const messages = yield* read(() =>
        db.all(sql`WITH candidates AS (
        SELECT sequence,message FROM execution_history
        WHERE session_id = ${execution.sessionId} AND generation = ${state.generation ?? "initial"}
        AND sequence > ${after} ORDER BY sequence LIMIT ${limit}
      ), bounded AS (
        SELECT sequence,message,SUM(length(CAST(message AS BLOB))) OVER (ORDER BY sequence) AS bytes FROM candidates
      ) SELECT sequence,message FROM bounded WHERE bytes <= 524288 ORDER BY sequence`),
      )
      const parsedMessages = yield* Effect.forEach(
        messages,
        Effect.fnUntraced(function* (message) {
          const record = yield* parse(
            Schema.Struct({ sequence: P.Sequence, message: Schema.String }),
            message,
          )
          return {
            sequence: record.sequence,
            message: yield* parseJson(P.HistoryJson, record.message),
          }
        }),
      )
      const last = parsedMessages.at(-1)?.sequence ?? after
      const revisionNow = yield* store.session(execution.sessionId)
      if (revisionNow.revision !== row.revision)
        return yield* new ExecutionError({ reason: "RevisionConflict" })
      if (parsedMessages.length === 0 && after + 1 < historyLength) {
        return yield* new ExecutionError({ reason: "InvalidTransition" })
      }
      let next: number | null = null
      if (last + 1 < historyLength) next = last
      const result = P.Snapshot.make({
        ...(state.reset === undefined ? {} : { reset: state.reset }),
        startedAt: yield* parse(Schema.NullOr(P.Timestamp), row.startedAt),
        ...(state.nativeState === undefined
          ? {}
          : { nativeState: state.nativeState }),
        threadId: yield* parse(P.ThreadId, row.threadId),
        payload,
        history: parsedMessages.map((message) => message.message),
        environment: state.environment,
        system: state.system,
        prompt,
        promptHeld: state.promptHeld,
        resumed: state.resumed,
        usage: state.usage,
        committedThrough: active.committedThrough,
        next,
        revision: row.revision,
        ...(payload._tag === "Message" && payload.metadata !== undefined
          ? { metadata: payload.metadata }
          : {}),
      })
      return result
    }, retryConflict)

    const checkpointWrites = Effect.fn("Execution.checkpointWrites")(function* (
      active: P.Attempt,
      firstSequence: number,
      events: ReadonlyArray<P.ExecutionEvent>,
    ) {
      if (events.length > 32) {
        return yield* new ExecutionError({ reason: "SequenceConflict" })
      }
      if (firstSequence <= active.committedThrough && events.length > 0) {
        const lastSequence = firstSequence + events.length - 1
        if (lastSequence > active.committedThrough)
          return yield* new ExecutionError({ reason: "SequenceConflict" })
        const previous = yield* read(() =>
          db
            .select()
            .from(T.events)
            .where(
              and(
                eq(T.events.attemptId, active.execution.attemptId),
                sql`${T.events.sequence} BETWEEN ${firstSequence} AND ${lastSequence}`,
              ),
            )
            .orderBy(asc(T.events.sequence))
            .limit(32),
        )
        if (
          previous.length !== events.length ||
          previous.some((row, index) => row.event !== canonical(events[index]))
        ) {
          return yield* new ExecutionError({ reason: "SequenceConflict" })
        }
        return []
      }
      if (firstSequence !== active.committedThrough + 1) {
        return yield* new ExecutionError({ reason: "SequenceConflict" })
      }
      return store.eventWrites(active.execution, firstSequence, events)
    })

    const checkpoint = Effect.fn("Execution.checkpoint")(function* (
      principal: P.MachineId,
      input: P.CheckpointInput,
    ) {
      yield* store.authorize(principal, input.execution.machine)
      const replayed = yield* store.replay(
        input.execution.sessionId,
        input.operationId,
        "checkpoint",
        input,
        P.CheckpointResult,
      )
      if (replayed !== null) return replayed
      const active = yield* store.attempt(input.execution)
      if (active.state !== "Running")
        return yield* new ExecutionError({ reason: "InvalidTransition" })
      if (
        input.events.length > 0 &&
        (yield* store.request(input.execution.requestKey)).work.payload._tag ===
          "Command"
      )
        return yield* new ExecutionError({ reason: "InvalidInput" })
      const current = yield* store.session(input.execution.sessionId)
      const writes = yield* checkpointWrites(
        active,
        input.firstSequence,
        input.events,
      )
      if (writes.length > 0) {
        const saved = yield* store.snapshotState(current.sessionId)
        const next = yield* reduceSnapshot(saved, input.events)
        writes.push(
          ...(yield* TurnDetails.writes(input.execution, input.events)),
          ...store.historyWrites(current.sessionId, next.historyChanges),
          store.snapshotWrite(current.sessionId, next.state),
        )
      }
      const result = P.CheckpointResult.make({
        committedThrough: Math.max(
          active.committedThrough,
          input.firstSequence + input.events.length - 1,
        ),
      })
      writes.push(
        sql`UPDATE execution_attempts SET committed_through = ${result.committedThrough}
        WHERE attempt_id = ${input.execution.attemptId}`,
        store.record(
          current.sessionId,
          input.operationId,
          "checkpoint",
          input,
          result,
        ),
      )
      yield* store.commit(current, writes, input.execution.machine)
      return result
    }, retryConflict)

    const complete = Effect.fn("Execution.complete")(function* (
      principal: P.MachineId,
      input: P.CompleteInput,
    ) {
      yield* store.authorize(principal, input.execution.machine)
      const replayed = yield* store.replay(
        input.execution.sessionId,
        input.operationId,
        "complete",
        input,
        P.CompleteResult,
      )
      if (replayed !== null) return replayed
      const active = yield* store.attempt(input.execution)
      if (active.state !== "Running" && active.state !== "Interrupted") {
        return yield* new ExecutionError({ reason: "InvalidTransition" })
      }
      const request = yield* store.request(input.execution.requestKey)
      if (
        request.work.payload._tag === "Command" &&
        input.checkpoint.events.length > 0
      )
        return yield* new ExecutionError({ reason: "InvalidInput" })
      const current = yield* store.session(input.execution.sessionId)
      const writes = yield* checkpointWrites(
        active,
        input.checkpoint.firstSequence,
        input.checkpoint.events,
      )
      const savedSnapshot = yield* store.snapshotState(current.sessionId)
      let completedSnapshot = savedSnapshot
      const fresh = writes.length > 0
      if (fresh) {
        const next = yield* reduceSnapshot(
          savedSnapshot,
          input.checkpoint.events,
        )
        completedSnapshot = next.state
        writes.push(
          ...store.historyWrites(current.sessionId, next.historyChanges),
          store.snapshotWrite(current.sessionId, next.state),
        )
      }
      if (completedSnapshot.pendingReplacement != null) {
        if (input.outcome._tag === "Succeeded")
          return yield* new ExecutionError({ reason: "InvalidTransition" })
        writes.push(
          ...store.historyWrites(current.sessionId, [
            {
              _tag: "Replace",
              generation: `replacement:${completedSnapshot.pendingReplacement.replacementId}`,
              firstSequence: 0,
              messages: [],
            },
          ]),
          store.snapshotWrite(current.sessionId, {
            ...completedSnapshot,
            pendingReplacement: null,
          }),
        )
      }
      const result = P.CompleteResult.make({
        outcome: input.outcome,
        committedThrough: Math.max(
          active.committedThrough,
          input.checkpoint.firstSequence + input.checkpoint.events.length - 1,
        ),
      })
      writes.push(
        ...(yield* CommandCompletion.writes(
          request.work,
          input,
          yield* store.runtime.now,
        )),
        ...(yield* TurnDetails.writes(
          input.execution,
          fresh ? input.checkpoint.events : [],
          yield* store.runtime.now,
        )),
        sql`UPDATE execution_attempts SET state = 'Finished', outcome = ${canonical(input.outcome)},
        committed_through = ${result.committedThrough} WHERE attempt_id = ${input.execution.attemptId}`,
        sql`UPDATE execution_requests SET state = 'Finished' WHERE request_key = ${input.execution.requestKey}`,
        store.record(
          current.sessionId,
          input.operationId,
          "complete",
          input,
          result,
        ),
      )
      yield* store.commit(current, writes, input.execution.machine)
      return result
    }, retryConflict)

    const interrupt = Effect.fn("Execution.interrupt")(function* (
      principal: P.MachineId,
      input: P.InterruptInput,
    ) {
      yield* store.authorize(principal, input.execution.machine)
      const replayed = yield* store.replay(
        input.execution.sessionId,
        input.operationId,
        "interrupt",
        input,
        P.Attempt,
      )
      if (replayed !== null) return replayed
      const active = yield* store.attempt(input.execution)
      if (active.state !== "Running")
        return yield* new ExecutionError({ reason: "InvalidTransition" })
      const current = yield* store.session(input.execution.sessionId)
      const result = P.Attempt.make({
        ...active,
        state: "Interrupted",
        interruption: input.reason,
      })
      yield* store.commit(
        current,
        [
          sql`UPDATE execution_attempts SET state = 'Interrupted', interruption = ${input.reason}
        WHERE attempt_id = ${input.execution.attemptId}`,
          store.record(
            current.sessionId,
            input.operationId,
            "interrupt",
            input,
            result,
          ),
        ],
        input.execution.machine,
      )
      return result
    }, retryConflict)

    const reconcile = Effect.fn("Execution.reconcile")(function* (
      principal: P.MachineId,
      input: P.ReconcileInput,
    ) {
      const expectedMachineId = input.expectedMachineId
      const identity = P.MachineIdentity.make({
        machineId: principal,
        incarnationId: input.incarnationId,
      })
      yield* store.authorize(principal, identity)
      if (principal !== input.execution.machine.machineId)
        return yield* new ExecutionError({ reason: "WrongMachine" })
      if (expectedMachineId !== undefined && expectedMachineId !== principal) {
        return yield* new ExecutionError({ reason: "WrongMachine" })
      }
      if (expectedMachineId !== undefined) {
        yield* assertAssignment(
          principal,
          yield* store.session(input.execution.sessionId),
        )
      }
      const replayed = yield* store.replay(
        input.execution.sessionId,
        input.operationId,
        "reconcile",
        input,
        P.ReconcileResult,
      )
      if (replayed !== null) {
        if (expectedMachineId !== undefined) {
          yield* assertAssignment(
            principal,
            yield* store.session(input.execution.sessionId),
          )
        }
        return replayed
      }
      const previous = yield* store.attempt(input.execution)
      if (previous.state !== "Running" && previous.state !== "Interrupted") {
        return yield* new ExecutionError({ reason: "InvalidTransition" })
      }
      if (input.incarnationId === input.execution.machine.incarnationId) {
        return yield* new ExecutionError({ reason: "StaleIncarnation" })
      }
      const current = yield* store.session(input.execution.sessionId)
      yield* assertAssignment(principal, current)
      const expectedSessionGuard =
        expectedMachineId === undefined
          ? sql`1`
          : sql`EXISTS (
            SELECT 1 FROM execution_sessions WHERE session_id = ${current.sessionId}
              AND machine_id = ${expectedMachineId}
          )`
      if (current.ended) {
        const outcome = P.TurnOutcome.cases.Stopped.make({
          reason: "Session reset; predecessor confirmed stopped",
        })
        const result = P.ReconcileResult.cases.Stopped.make({
          execution: input.execution,
          outcome,
          committedThrough: previous.committedThrough,
        })
        yield* store.commit(
          current,
          [
            sql`UPDATE execution_attempts SET state = 'Finished', outcome = ${canonical(outcome)}
          WHERE attempt_id = ${previous.execution.attemptId}`,
            sql`UPDATE execution_requests SET state = 'Finished' WHERE request_key = ${previous.execution.requestKey}`,
            store.record(
              current.sessionId,
              input.operationId,
              "reconcile",
              input,
              result,
            ),
          ],
          identity,
          expectedSessionGuard,
        )
        return result
      }
      const attemptId = yield* store.runtime.nextAttemptId
      const now = yield* store.runtime.now
      const execution = P.ExecutionRef.make({
        ...input.execution,
        attemptId,
        machine: identity,
      })
      const committedThrough = previous.committedThrough + 1
      const result = P.ReconcileResult.cases.Resumed.make({
        execution,
        previousAttemptId: previous.execution.attemptId,
        committedThrough,
      })
      const savedSnapshot = yield* store.snapshotState(current.sessionId)
      const nextSnapshot = {
        ...savedSnapshot,
        resumed: true,
        pendingReplacement: null,
      }
      yield* store.commit(
        current,
        [
          sql`UPDATE execution_attempts SET state = 'Reconciled' WHERE attempt_id = ${previous.execution.attemptId}`,
          sql`INSERT INTO execution_attempts
        (attempt_id,session_id,request_key,turn_id,machine_id,incarnation_id,claim_operation_id,state,committed_through,created_at)
        VALUES (${attemptId},${execution.sessionId},${execution.requestKey},${execution.turnId},${principal},
        ${identity.incarnationId},${input.operationId},'Running',${committedThrough},${now})`,
          ...store.eventWrites(execution, committedThrough, [
            P.ExecutionEvent.cases.Restart.make({ note: input.note }),
          ]),
          store.record(
            current.sessionId,
            input.operationId,
            "reconcile",
            input,
            result,
          ),
          store.snapshotWrite(current.sessionId, nextSnapshot),
          ...store.historyWrites(
            current.sessionId,
            savedSnapshot.pendingReplacement == null
              ? []
              : [
                  {
                    _tag: "Replace",
                    generation: `replacement:${savedSnapshot.pendingReplacement.replacementId}`,
                    firstSequence: 0,
                    messages: [],
                  },
                ],
          ),
        ],
        identity,
        expectedSessionGuard,
      )
      return result
    }, retryConflict)

    const listControls = Effect.fn("Execution.listControls")(function* (
      principal: P.MachineId,
      input: P.ListControlsInput,
    ) {
      const active = yield* getAttempt(principal, input.execution)
      if (active.state !== "Running" && active.state !== "Interrupted") {
        return yield* new ExecutionError({ reason: "InvalidTransition" })
      }
      const limit = yield* bound(input.limit)
      const rows = yield* read(() =>
        db
          .select()
          .from(T.controls)
          .where(
            and(
              eq(T.controls.attemptId, input.execution.attemptId),
              input.after === null
                ? undefined
                : sql`${T.controls.admissionSequence} > (
        SELECT admission_sequence FROM execution_controls WHERE attempt_id = ${input.execution.attemptId}
        AND operation_id = ${input.after}
      )`,
            ),
          )
          .orderBy(
            asc(T.controls.admissionSequence),
            asc(T.controls.operationId),
          )
          .limit(limit + 1),
      )
      const controls = yield* Effect.forEach(
        rows.slice(0, limit),
        Effect.fnUntraced(function* (row) {
          const control = yield* parseJson(
            P.ControlInput.fields.control,
            row.control,
          )
          return yield* parse(P.Control, {
            ...row,
            execution: input.execution,
            control,
          })
        }),
      )
      let next: P.OperationId | null = null
      if (rows.length > limit) next = controls.at(-1)?.operationId ?? null
      return { controls, next }
    })

    const acknowledgeControl = Effect.fn("Execution.acknowledgeControl")(
      function* (principal: P.MachineId, input: P.AcknowledgeControlInput) {
        const active = yield* getAttempt(principal, input.execution)
        if (active.state !== "Running" && active.state !== "Interrupted") {
          return yield* new ExecutionError({ reason: "InvalidTransition" })
        }
        const current = yield* store.session(input.execution.sessionId)
        const rows = yield* read(() =>
          db
            .select()
            .from(T.controls)
            .where(
              and(
                eq(T.controls.sessionId, input.execution.sessionId),
                eq(T.controls.operationId, input.operationId),
              ),
            )
            .limit(1),
        )
        const control = rows[0]
        if (control === undefined)
          return yield* new ExecutionError({ reason: "NotFound" })
        if (control.attemptId !== input.execution.attemptId)
          return yield* new ExecutionError({ reason: "AttemptConflict" })
        if (control.acknowledged) return
        yield* store.commit(
          current,
          [
            sql`UPDATE execution_controls SET acknowledged = 1
        WHERE session_id = ${current.sessionId} AND operation_id = ${input.operationId}`,
          ],
          input.execution.machine,
        )
      },
    )

    const events = Effect.fn("Execution.events")(function* (
      principal: P.MachineId,
      input: {
        readonly execution: P.ExecutionRef
        readonly afterSequence: number
        readonly limit: number
      },
    ) {
      yield* getAttempt(principal, input.execution)
      const limit = yield* bound(input.limit)
      const after = yield* Schema.decodeUnknownEffect(
        P.CheckpointResult.fields.committedThrough,
      )(input.afterSequence).pipe(
        Effect.mapError(() => new ExecutionError({ reason: "InvalidInput" })),
      )
      const rows = yield* read(() =>
        db
          .select({
            sequence: T.events.sequence,
            event: T.events.event,
          })
          .from(T.events)
          .innerJoin(T.attempts, eq(T.attempts.attemptId, T.events.attemptId))
          .where(
            and(
              eq(T.attempts.turnId, input.execution.turnId),
              gt(T.events.sequence, after),
            ),
          )
          .orderBy(asc(T.events.sequence))
          .limit(limit),
      )
      return yield* Effect.forEach(
        rows,
        Effect.fnUntraced(function* (row) {
          const sequence = yield* parse(P.Sequence, row.sequence)
          const event = yield* parseJson(P.ExecutionEvent, row.event)
          return { sequence, event }
        }),
      )
    })

    return Execution.of({
      listAttempts,
      snapshot,
      listWork,
      claim,
      checkpoint,
      complete,
      interrupt,
      reconcile,
      getAttempt,
      listControls,
      acknowledgeControl,
      events,
    })
  }),
)
