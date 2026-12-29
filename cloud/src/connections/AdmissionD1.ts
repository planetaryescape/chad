import { eq, sql, type SQL } from "drizzle-orm"
import { Effect, Layer, Schema } from "effect"
import {
  D1ExecutionStore,
  canonical,
  parse,
  parseJson,
  read,
  retryConflict,
} from "../execution/D1Store.ts"
import { ExecutionError } from "../execution/Errors.ts"
import * as P from "../execution/Protocol.ts"
import { initialSnapshot } from "../execution/Snapshot.ts"
import { ownedBy } from "../persistence/ConnectionStore.ts"
import { Admission, Receive, Receipt, ReceiptInput } from "./Admission.ts"
import { connectionReceipts } from "./schema.ts"

export const layer = Layer.effect(
  Admission,
  Effect.gen(function* () {
    const store = yield* D1ExecutionStore
    const receive = Effect.fn("ConnectionAdmission.receive")(function* (
      raw: Receive,
    ) {
      const input = yield* Schema.decodeUnknownEffect(Receive, {
        onExcessProperty: "error",
      })(raw).pipe(
        Effect.mapError(() => new ExecutionError({ reason: "InvalidInput" })),
      )
      const payload = input.payload
      if (payload._tag !== "Message")
        return yield* new ExecutionError({ reason: "InvalidInput" })
      const { connector, ...identity } = input
      const permission = sql`${ownedBy(connector, connector.connectionId)}
        AND EXISTS (SELECT 1 FROM execution_machines
          WHERE machine_id = ${connector.connectorId} AND revoked = 0)
        AND EXISTS (SELECT 1 FROM connection_policies, json_each(connection_policies.actor_ids)
          WHERE workspace_id = ${connector.workspaceId} AND connection_id = ${connector.connectionId}
            AND json_each.value = ${connector.actorId})`
      const allowed = yield* parse(
        Schema.Array(Schema.Struct({ allowed: Schema.Int })),
        yield* read(() =>
          store.db.all(
            sql`SELECT CASE WHEN ${permission} THEN 1 ELSE 0 END AS allowed`,
          ),
        ),
      )
      if (allowed[0]?.allowed !== 1)
        return yield* new ExecutionError({ reason: "Forbidden" })
      const replayed = yield* read(() =>
        store.db
          .select()
          .from(connectionReceipts)
          .where(eq(connectionReceipts.requestKey, input.requestKey))
          .limit(1),
      )
      if (replayed[0] !== undefined) {
        const original = yield* parseJson(ReceiptInput, replayed[0].input)
        if (
          canonical(original) !==
          canonical({
            ...identity,
            sessionId: original.sessionId,
            machineId: original.machineId,
          })
        )
          return yield* new ExecutionError({ reason: "RequestConflict" })
        const previous = yield* store.session(original.sessionId)
        const current = yield* store.session(input.sessionId)
        if (previous.threadId !== current.threadId)
          return yield* new ExecutionError({ reason: "WrongMachine" })
        return yield* parseJson(Receipt, replayed[0].receipt)
      }
      let current = yield* store.session(input.sessionId)
      let followed = 0
      while (current.ended && current.successorId !== null) {
        if (followed++ >= 100)
          return yield* new ExecutionError({ reason: "SessionEnded" })
        current = yield* store.session(current.successorId)
      }
      if (current.ended)
        return yield* new ExecutionError({ reason: "SessionEnded" })
      if ((yield* store.machine(current.machineId)).safe.revoked)
        return yield* new ExecutionError({ reason: "Forbidden" })
      const active = yield* store.unresolved(current.sessionId)
      const operationId = P.OperationId.make(input.requestKey)
      const writes: Array<SQL> = []
      let receipt: Receipt
      const control = (value: P.Control["control"]) => {
        if (active === null) return null
        const result = P.Control.make({
          operationId,
          execution: active.execution,
          control: value,
          acknowledged: false,
        })
        writes.push(sql`INSERT INTO execution_controls (session_id,operation_id,attempt_id,control,admission_sequence)
        VALUES (${current.sessionId},${operationId},${active.execution.attemptId},
        ${canonical(value)},${current.revision + 1})`)
        return result
      }
      if (input.command === "reset") {
        const reset = P.ResetContext.make({
          previousSessionId: current.sessionId,
          operationId,
        })
        const next = P.Session.make({
          sessionId: P.SessionId.make(`chat-reset:${input.requestKey}`),
          threadId: current.threadId,
          machineId: current.machineId,
          revision: 0,
          ended: false,
          successorId: null,
        })
        writes.push(
          sql`UPDATE execution_sessions SET ended = 1, successor_id = ${next.sessionId} WHERE session_id = ${current.sessionId}`,
          sql`UPDATE execution_requests SET state = 'Cancelled' WHERE session_id = ${current.sessionId} AND state = 'Pending'`,
          sql`INSERT INTO execution_sessions (session_id,thread_id,machine_id,snapshot) VALUES (${next.sessionId},${next.threadId},${next.machineId},${canonical({ ...initialSnapshot(), reset })})`,
        )
        control({ _tag: "Stop", reason: "Session reset" })
        receipt = Receipt.cases.Reset.make({
          session: next,
          previousSessionId: current.sessionId,
          reset,
        })
      } else if (input.command === "stop") {
        writes.push(
          sql`UPDATE execution_requests SET state = 'Cancelled' WHERE session_id = ${current.sessionId} AND state = 'Pending'`,
        )
        receipt = Receipt.cases.StopRequested.make({
          sessionId: current.sessionId,
          control: control({ _tag: "Stop", reason: "Owner requested stop" }),
        })
      } else if (active !== null) {
        const steering = yield* Schema.decodeUnknownEffect(
          P.ControlInput.fields.control,
          { onExcessProperty: "error" },
        )({
          _tag: "Steer",
          text: payload.text,
          ...(payload.metadata === undefined
            ? {}
            : { metadata: payload.metadata }),
        }).pipe(
          Effect.mapError(() => new ExecutionError({ reason: "InvalidInput" })),
        )
        const result = control(steering)
        if (result === null)
          return yield* new ExecutionError({ reason: "InvalidTransition" })
        receipt = Receipt.cases.Steered.make({ control: result })
      } else {
        const now = yield* store.runtime.now
        const request = P.WorkRequest.make({
          sessionId: current.sessionId,
          requestKey: input.requestKey,
          turnId: input.turnId,
          payload: input.payload,
          createdAt: now,
        })
        writes.push(sql`INSERT INTO execution_requests (request_key,session_id,turn_id,payload,prompt,state,created_at,admission_sequence)
        VALUES (${input.requestKey},${current.sessionId},${input.turnId},${canonical(input.payload)},${input.prompt ?? null},
        'Pending',${now},${current.revision + 1})`)
        receipt = Receipt.cases.Admitted.make({ request })
      }
      writes.push(sql`INSERT INTO connection_receipts (request_key,input,receipt)
      VALUES (${input.requestKey},${canonical(identity)},${canonical(receipt)})`)
      yield* store.commit(
        current,
        writes,
        undefined,
        sql`${permission} AND EXISTS (SELECT 1 FROM execution_machines WHERE machine_id = ${current.machineId} AND revoked = 0)`,
      )
      return receipt
    }, retryConflict)
    return Admission.of({ receive })
  }),
).pipe(Layer.provide(D1ExecutionStore.layer))
