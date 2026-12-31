import { and, eq, sql, type SQL } from "drizzle-orm"
import { Effect, Layer, Schema } from "effect"
import {
  D1ExecutionStore,
  canonical,
  parse,
  parseJson,
  read,
  retryConflict,
} from "../execution/D1Store.ts"
import { ExecutionError, ExecutionStorageError } from "../execution/Errors.ts"
import * as P from "../execution/Protocol.ts"
import { initialSnapshot } from "../execution/Snapshot.ts"
import { ownedBy } from "../persistence/ConnectionStore.ts"
import { D1Binding } from "../storage/D1.ts"
import { Admission, Receive, Receipt, ReceiptInput } from "./Admission.ts"
import { connectionReceipts } from "./schema.ts"
import { commandClaims } from "./commands-schema.ts"
import * as ImportedReceipts from "./ImportedReceipts.ts"

export const layer = Layer.effect(
  Admission,
  Effect.gen(function* () {
    const store = yield* D1ExecutionStore
    const binding = yield* D1Binding
    const receive = Effect.fn("ConnectionAdmission.receive")(function* (
      raw: Receive,
    ) {
      const input = yield* Schema.decodeUnknownEffect(Receive, {
        onExcessProperty: "error",
      })(raw).pipe(
        Effect.mapError(() => new ExecutionError({ reason: "InvalidInput" })),
      )
      const payload = input.payload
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
        // Admission itself can create the session. Keep the first captured
        // fact on retries, including two overlapping first admissions.
        let repeatedPayload = identity.payload
        if (
          original.payload._tag === "Command" &&
          original.payload.command === "mention" &&
          repeatedPayload._tag === "Command" &&
          repeatedPayload.command === "mention"
        ) {
          if (
            original.payload.mention === undefined ||
            repeatedPayload.mention === undefined
          )
            return yield* new ExecutionStorageError({ reason: "CorruptData" })
          repeatedPayload = {
            ...repeatedPayload,
            mention: {
              ...repeatedPayload.mention,
              known: original.payload.mention.known,
            },
          }
        }
        if (
          canonical(original) !==
          canonical({
            ...identity,
            payload: repeatedPayload,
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
      const imported =
        payload._tag === "Command"
          ? yield* ImportedReceipts.lookup(current.machineId, current, {
              ...payload.target,
              messageId: payload.target.eventId,
              text: payload.to ?? "",
              command: payload.command,
              ...(payload.model === undefined ? {} : { model: payload.model }),
              ...(payload.mention?.kind === undefined
                ? {}
                : { threadKind: payload.mention.kind }),
            }).pipe(
              Effect.provideService(D1Binding, binding),
              Effect.mapError((error) => {
                if (error.reason === "corrupt_store")
                  return new ExecutionStorageError({ reason: "CorruptData" })
                if (error.reason === "storage")
                  return new ExecutionStorageError({ reason: "Unavailable" })
                return new ExecutionError({
                  reason:
                    error.reason === "forbidden"
                      ? "Forbidden"
                      : "RequestConflict",
                })
              }),
            )
          : null
      const active = yield* store.unresolved(current.sessionId)
      const activePayload =
        active === null
          ? null
          : (yield* store.request(active.execution.requestKey)).work.payload
      const legacy =
        payload._tag === "Command"
          ? yield* read(() =>
              store.db
                .select()
                .from(commandClaims)
                .where(
                  and(
                    eq(commandClaims.workspaceId, payload.target.workspaceId),
                    eq(commandClaims.connectionId, payload.target.connectionId),
                    eq(commandClaims.eventId, payload.target.eventId),
                  ),
                )
                .limit(1),
            )
          : []
      const legacyClaim = legacy[0]
      if (
        legacyClaim !== undefined &&
        payload._tag === "Command" &&
        (legacyClaim.threadId !== payload.target.threadId ||
          legacyClaim.actorId !== payload.target.actorId ||
          legacyClaim.command !== payload.command)
      )
        return yield* new ExecutionError({ reason: "RequestConflict" })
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
      if (imported !== null) {
        receipt = imported
      } else if (legacyClaim !== undefined) {
        receipt = Receipt.cases.Imported.make({
          sessionId: current.sessionId,
          sourceKey: legacyClaim.eventId,
          disposition: "CommandConsumed",
        })
      } else if (input.command === "reset") {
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
      } else if (
        active !== null &&
        activePayload?._tag !== "Command" &&
        payload._tag === "Message"
      ) {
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
        sql`${permission} AND EXISTS (SELECT 1 FROM execution_machines WHERE machine_id = ${current.machineId} AND revoked = 0)
          AND ${
            payload._tag === "Command" && legacyClaim === undefined
              ? sql`NOT EXISTS (SELECT 1 FROM connection_command_claims
                WHERE workspace_id = ${payload.target.workspaceId} AND connection_id = ${payload.target.connectionId}
                  AND event_id = ${payload.target.eventId})`
              : sql`1`
          }`,
      )
      return receipt
    }, retryConflict)
    return Admission.of({ receive })
  }),
).pipe(Layer.provide(D1ExecutionStore.layer))
