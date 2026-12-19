import { and, eq, sql, type SQL } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { SQLiteAsyncDialect } from "drizzle-orm/sqlite-core"
import { Context, Effect, Layer, Schema } from "effect"
import { D1Binding } from "../storage/D1.js"
import { ExecutionError, ExecutionStorageError } from "./Errors.js"
import * as P from "./Protocol.js"
import { ExecutionRuntime } from "./Services.js"
import { SnapshotState, type HistoryChange } from "./Snapshot.js"
import * as T from "./Tables.js"
import { executionAllowedSql } from "../import/Gate.ts"

export const retryConflict = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.retry({
      times: 3,
      while: (error) =>
        error instanceof ExecutionError && error.reason === "RevisionConflict",
    }),
  )

export const canonical = (value: unknown): string => {
  if (value === null || typeof value !== "object")
    return JSON.stringify(value) ?? "null"
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  return `{${Object.entries(value)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
    .join(",")}}`
}

const classify = (cause: unknown): ExecutionError | ExecutionStorageError => {
  if (cause instanceof Error) {
    if (
      cause.message.includes("execution_revision_guard") ||
      cause.message.includes("UNIQUE constraint failed")
    ) {
      return new ExecutionError({ reason: "RevisionConflict" })
    }
    if (cause.cause !== undefined && cause.cause !== cause)
      return classify(cause.cause)
  }
  return new ExecutionStorageError({ reason: "Unavailable" })
}

export const read = <A>(operation: () => PromiseLike<A>) =>
  Effect.tryPromise({
    try: async () => await operation(),
    catch: classify,
  })

export const parse = <S extends Schema.Constraint>(schema: S, value: unknown) =>
  Schema.decodeUnknownEffect(schema)(value).pipe(
    Effect.mapError(() => new ExecutionStorageError({ reason: "CorruptData" })),
  )

export const parseJson = <S extends Schema.Constraint>(
  schema: S,
  value: unknown,
) => parse(Schema.fromJsonString(schema), value)

const make = Effect.gen(function* () {
  const binding = yield* D1Binding
  const runtime = yield* ExecutionRuntime
  const db = drizzle(binding)
  const dialect = new SQLiteAsyncDialect()
  const BindParameters = Schema.Array(
    Schema.Union([Schema.String, Schema.Number, Schema.Null]),
  )

  const atomic = Effect.fn("ExecutionStore.atomic")(function* (
    statements: ReadonlyArray<SQL>,
  ) {
    const prepared = yield* Effect.forEach(
      statements,
      Effect.fnUntraced(function* (statement) {
        const compiled = dialect.sqlToQuery(statement)
        const parameters = yield* parse(BindParameters, compiled.params)
        return binding.prepare(compiled.sql).bind(...parameters)
      }),
    )
    yield* read(() => binding.batch(prepared))
  })

  const machine = Effect.fn("ExecutionStore.machine")(function* (
    machineId: P.MachineId,
  ) {
    const rows = yield* read(() =>
      db
        .select()
        .from(T.machines)
        .where(eq(T.machines.machineId, machineId))
        .limit(1),
    )
    const row = rows[0]
    if (row === undefined)
      return yield* new ExecutionError({ reason: "NotFound" })
    const capabilities = yield* parseJson(P.Capabilities, row.capabilities)
    const readyCapabilities = yield* parseJson(
      P.Capabilities,
      row.readyCapabilities,
    )
    const safe = yield* parse(P.Machine, {
      ...row,
      capabilities,
      readyCapabilities,
    })
    return { safe, credentialHash: row.credentialHash }
  })

  const authorize = Effect.fn("ExecutionStore.authorize")(function* (
    principal: P.MachineId,
    identity: P.MachineIdentity,
  ) {
    if (principal !== identity.machineId)
      return yield* new ExecutionError({ reason: "WrongMachine" })
    const record = yield* machine(principal)
    if (record.safe.revoked)
      return yield* new ExecutionError({ reason: "Forbidden" })
    if (record.safe.incarnationId !== identity.incarnationId) {
      return yield* new ExecutionError({ reason: "StaleIncarnation" })
    }
    return record.safe
  })

  const session = Effect.fn("ExecutionStore.session")(function* (
    sessionId: P.SessionId,
  ) {
    const rows = yield* read(() =>
      db
        .select()
        .from(T.sessions)
        .where(eq(T.sessions.sessionId, sessionId))
        .limit(1),
    )
    if (rows[0] === undefined)
      return yield* new ExecutionError({ reason: "NotFound" })
    return yield* parse(P.Session, rows[0])
  })

  const request = Effect.fn("ExecutionStore.request")(function* (
    requestKey: P.RequestKey,
  ) {
    const rows = yield* read(() =>
      db
        .select()
        .from(T.requests)
        .where(eq(T.requests.requestKey, requestKey))
        .limit(1),
    )
    const row = rows[0]
    if (row === undefined)
      return yield* new ExecutionError({ reason: "NotFound" })
    const payload = yield* parseJson(P.RequestPayload, row.payload)
    const work = yield* parse(P.WorkRequest, { ...row, payload })
    const state = yield* parse(
      Schema.Literals(["Pending", "Claimed", "Finished", "Cancelled"]),
      row.state,
    )
    return { work, state, prompt: row.prompt }
  })

  const attemptRow = Effect.fn("ExecutionStore.attemptRow")(function* (
    row: typeof T.attempts.$inferSelect,
  ) {
    const execution = {
      sessionId: row.sessionId,
      requestKey: row.requestKey,
      turnId: row.turnId,
      attemptId: row.attemptId,
      machine: { machineId: row.machineId, incarnationId: row.incarnationId },
    }
    let outcome: P.TurnOutcome | null = null
    if (row.outcome !== null)
      outcome = yield* parseJson(P.TurnOutcome, row.outcome)
    const parsed = yield* parse(P.Attempt, { ...row, execution, outcome })
    if ((parsed.state === "Finished") !== (parsed.outcome !== null)) {
      return yield* new ExecutionStorageError({ reason: "CorruptData" })
    }
    return parsed
  })

  const attempt = Effect.fn("ExecutionStore.attempt")(function* (
    execution: P.ExecutionRef,
  ) {
    const rows = yield* read(() =>
      db
        .select()
        .from(T.attempts)
        .where(eq(T.attempts.attemptId, execution.attemptId))
        .limit(1),
    )
    if (rows[0] === undefined)
      return yield* new ExecutionError({ reason: "NotFound" })
    const result = yield* attemptRow(rows[0])
    if (canonical(result.execution) !== canonical(execution))
      return yield* new ExecutionError({ reason: "AttemptConflict" })
    return result
  })

  const unresolved = Effect.fn("ExecutionStore.unresolved")(function* (
    sessionId: P.SessionId,
  ) {
    const rows = yield* read(() =>
      db
        .select()
        .from(T.attempts)
        .where(
          and(
            eq(T.attempts.sessionId, sessionId),
            sql`${T.attempts.state} IN ('Running', 'Interrupted')`,
          ),
        )
        .limit(1),
    )
    if (rows[0] === undefined) return null
    return yield* attemptRow(rows[0])
  })

  const unresolvedThread = Effect.fn("ExecutionStore.unresolvedThread")(
    function* (current: P.Session) {
      const rows = yield* read(() =>
        db
          .select({ attempt: T.attempts })
          .from(T.attempts)
          .innerJoin(T.sessions, eq(T.sessions.sessionId, T.attempts.sessionId))
          .where(
            and(
              eq(T.sessions.threadId, current.threadId),
              sql`${T.attempts.state} IN ('Running', 'Interrupted')`,
            ),
          )
          .limit(1),
      )
      if (rows[0] === undefined) return null
      return yield* attemptRow(rows[0].attempt)
    },
  )

  const snapshotState = Effect.fn("ExecutionStore.snapshotState")(function* (
    sessionId: P.SessionId,
  ) {
    const rows = yield* read(() =>
      db
        .select({ snapshot: T.sessions.snapshot })
        .from(T.sessions)
        .where(eq(T.sessions.sessionId, sessionId))
        .limit(1),
    )
    if (rows[0] === undefined)
      return yield* new ExecutionError({ reason: "NotFound" })
    return yield* parseJson(SnapshotState, rows[0].snapshot)
  })

  const snapshotWrite = (sessionId: P.SessionId, snapshot: SnapshotState) =>
    sql`UPDATE execution_sessions SET snapshot = ${canonical(snapshot)} WHERE session_id = ${sessionId}`

  const historyWrites = (
    sessionId: P.SessionId,
    changes: ReadonlyArray<HistoryChange>,
  ) => {
    const writes: Array<SQL> = []
    for (const change of changes) {
      if (change._tag === "Replace")
        writes.push(sql`DELETE FROM execution_history
        WHERE session_id = ${sessionId} AND generation = ${change.generation}`)
      if (change.messages.length > 0) {
        writes.push(sql`INSERT INTO execution_history (session_id,generation,sequence,message)
          SELECT ${sessionId},${change.generation},${change.firstSequence} + CAST(key AS INTEGER),
            CASE type WHEN 'object' THEN value WHEN 'array' THEN value WHEN 'true' THEN 'true'
            WHEN 'false' THEN 'false' ELSE json_quote(value) END
          FROM json_each(${canonical(change.messages)})`)
      }
    }
    return writes
  }

  const commit = Effect.fn("ExecutionStore.commit")(function* (
    current: P.Session,
    writes: ReadonlyArray<SQL>,
    identity?: P.MachineIdentity,
    additionalGuard: SQL = sql`1`,
  ) {
    let allowed: SQL = sql`1`
    if (identity !== undefined) {
      allowed = sql`EXISTS (
        SELECT 1 FROM execution_machines WHERE machine_id = ${identity.machineId}
        AND incarnation_id = ${identity.incarnationId} AND revoked = 0
      )`
    }
    const guard = sql`INSERT INTO execution_guards (key, valid)
      VALUES (1, CASE WHEN EXISTS (
        SELECT 1 FROM execution_sessions WHERE session_id = ${current.sessionId}
        AND revision = ${current.revision}
      ) AND ${allowed} AND ${additionalGuard} THEN 1 ELSE 0 END)`
    yield* atomic([
      sql`INSERT INTO execution_guards (key, valid)
        VALUES (3, CASE WHEN ${executionAllowedSql} THEN 1 ELSE NULL END)`,
      sql`DELETE FROM execution_guards WHERE key = 3`,
      guard,
      sql`DELETE FROM execution_guards WHERE key = 1`,
      sql`UPDATE execution_sessions SET revision = revision + 1 WHERE session_id = ${current.sessionId}`,
      ...writes,
    ])
  })

  const replay = Effect.fn("ExecutionStore.replay")(function* <
    S extends Schema.Constraint,
  >(
    sessionId: P.SessionId,
    operationId: P.OperationId,
    kind: string,
    input: unknown,
    resultSchema: S,
  ) {
    const rows = yield* read(() =>
      db
        .select()
        .from(T.operations)
        .where(
          and(
            eq(T.operations.sessionId, sessionId),
            eq(T.operations.operationId, operationId),
          ),
        )
        .limit(1),
    )
    const row = rows[0]
    if (row === undefined) return null
    if (row.kind !== kind || row.input !== canonical(input)) {
      return yield* new ExecutionError({ reason: "RequestConflict" })
    }
    return yield* parseJson(resultSchema, row.result)
  })

  const record = (
    sessionId: P.SessionId,
    operationId: P.OperationId,
    kind: string,
    input: unknown,
    result: unknown,
  ) =>
    sql`INSERT INTO execution_operations (session_id,operation_id,kind,input,result)
      VALUES (${sessionId},${operationId},${kind},${canonical(input)},${canonical(result)})`

  const eventWrites = (
    execution: P.ExecutionRef,
    firstSequence: number,
    batch: ReadonlyArray<P.ExecutionEvent>,
  ) =>
    batch.map(
      (
        event,
        offset,
      ) => sql`INSERT INTO execution_events (attempt_id,sequence,event)
      VALUES (${execution.attemptId},${firstSequence + offset},${canonical(event)})`,
    )

  return {
    db,
    runtime,
    atomic,
    machine,
    authorize,
    session,
    request,
    attempt,
    attemptRow,
    unresolved,
    unresolvedThread,
    snapshotState,
    snapshotWrite,
    historyWrites,
    commit,
    replay,
    record,
    eventWrites,
  }
})

export class D1ExecutionStore extends Context.Service<
  D1ExecutionStore,
  Effect.Success<typeof make>
>()("chad/cloud/execution/D1ExecutionStore") {
  static readonly layer = Layer.effect(D1ExecutionStore, make)
}
