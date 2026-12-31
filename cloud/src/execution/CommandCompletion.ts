import { sql, type SQL } from "drizzle-orm"
import { Effect, Schema } from "effect"
import { Notice, producerAllowed } from "../persistence/Notices.ts"
import { canonical } from "./D1Store.ts"
import { ExecutionError } from "./Errors.ts"
import type * as P from "./Protocol.ts"

const CommandResult = Schema.Struct({
  summary: Schema.NonEmptyString.check(
    Schema.isMaxLength(8192),
    Schema.makeFilter((text) => new TextEncoder().encode(text).length <= 16384),
  ),
})

/** Recheck the trusted command and current permissions at the consuming SQL boundary. */
export const allowed = (
  request: P.WorkRequest,
  execution: P.ExecutionRef,
): SQL => {
  if (request.payload._tag !== "Command") return sql`0`
  const target = request.payload.target
  const machineId = execution.machine.machineId
  return sql`${producerAllowed({ workspaceId: target.workspaceId, machineId }, target.connectionId)}
    AND EXISTS (SELECT 1 FROM connection_policies p, json_each(p.actor_ids) actor
      WHERE p.workspace_id = ${target.workspaceId} AND p.connection_id = ${target.connectionId}
        AND actor.value = ${target.actorId})
    AND EXISTS (SELECT 1 FROM execution_sessions s JOIN execution_requests r ON r.session_id = s.session_id
      JOIN connection_receipts c ON c.request_key = r.request_key
      WHERE s.session_id = ${request.sessionId} AND s.machine_id = ${machineId} AND s.ended = 0
        AND r.request_key = ${request.requestKey} AND r.turn_id = ${request.turnId}
        AND r.state = 'Claimed' AND r.payload = ${canonical(request.payload)}
        AND json_extract(c.input,'$.command') = ${request.payload.command}
        AND json_extract(c.input,'$.machineId') = ${machineId}
        AND json_extract(c.input,'$.sessionId') = ${request.sessionId}
        AND json_extract(c.input,'$.requestKey') = ${request.requestKey}
        AND json_extract(c.input,'$.turnId') = ${request.turnId}
        AND json_extract(c.input,'$.payload') = ${canonical(request.payload)}
        AND json_extract(c.receipt,'$._tag') = 'Admitted'
        AND json_extract(c.receipt,'$.request') = ${canonical(request)})
    AND NOT EXISTS (SELECT 1 FROM execution_controls
      WHERE attempt_id = ${execution.attemptId} AND json_extract(control,'$._tag') = 'Stop')`
}

/** Commit the immutable response with completion, never as a second enqueue. */
export const writes = Effect.fn("CommandCompletion.writes")(function* (
  request: P.WorkRequest,
  input: P.CompleteInput,
  now: number,
): Effect.fn.Return<Array<SQL>, ExecutionError> {
  if (request.payload._tag !== "Command" || input.outcome._tag !== "Succeeded")
    return []
  const result = yield* Schema.decodeUnknownEffect(CommandResult, {
    onExcessProperty: "error",
  })(input.outcome.result).pipe(
    Effect.mapError(() => new ExecutionError({ reason: "InvalidInput" })),
  )
  const target = request.payload.target
  const machineId = input.execution.machine.machineId
  const event = {
    plugin: "chad-command",
    eventId: request.requestKey,
    actorId: target.actorId,
  }
  const notice = Notice.make({
    scope: { _tag: "Machine", workspaceId: target.workspaceId, machineId },
    key: `event:${JSON.stringify([event.plugin, event.eventId])}`,
    revision: 1,
    generation: 1,
    holds: true,
    recordedAt: now,
    lastSentAt: null,
    text: result.summary,
    target: {
      connectionId: target.connectionId,
      threadId: `discord:${target.threadId}`,
      direct: null,
    },
    event,
    attempts: 0,
    delivery: { _tag: "Pending" },
  })
  // Revocation or Stop/reset suppresses output, not completion. The receipt
  // binds the trusted ingress target to this exact accepted execution request.
  return [
    sql`INSERT INTO persistence_notices
    (workspace_id,scope_kind,scope_owner,key,connection_id,phase,revision,record)
    SELECT ${target.workspaceId},'Machine',${machineId},${notice.key},
      ${target.connectionId},'Pending',1,${canonical(notice)}
    WHERE ${allowed(request, input.execution)}
    ON CONFLICT DO NOTHING`,
  ]
})
