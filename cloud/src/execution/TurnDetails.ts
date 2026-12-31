import { sql, type SQL } from "drizzle-orm"
import { Effect, Schema } from "effect"
import { ExecutionError } from "./Errors.ts"
import type * as P from "./Protocol.ts"

const Marker = Schema.TaggedStruct("TurnMetadata", {})
const Metadata = Schema.TaggedStruct("TurnMetadata", {
  model: Schema.NullOr(Schema.String),
})

export const writes = Effect.fn("TurnDetails.writes")(function* (
  execution: P.ExecutionRef,
  events: ReadonlyArray<P.ExecutionEvent>,
  endedAt?: number,
) {
  let model: string | null = null
  let changed = false
  for (const event of events) {
    if (event._tag !== "Context" || !Schema.is(Marker)(event.update)) continue
    const metadata = yield* Schema.decodeUnknownEffect(Metadata)(
      event.update,
    ).pipe(
      Effect.mapError(() => new ExecutionError({ reason: "InvalidInput" })),
    )
    model = metadata.model
    changed = true
  }
  const result: Array<SQL> = []
  if (!changed && endedAt === undefined) return result
  result.push(sql`INSERT INTO execution_turn_details
    (request_key,model,started_at,ended_at,origin,native)
    SELECT r.request_key,${model},
      (SELECT MIN(a.created_at) FROM execution_attempts a
       WHERE a.request_key = r.request_key AND a.session_id = r.session_id),
      ${endedAt ?? null},
      CASE json_extract(r.payload,'$._tag')
        WHEN 'Message' THEN 'message' WHEN 'Plugin' THEN 'plugin' ELSE NULL END,
      '{}'
    FROM execution_requests r JOIN execution_sessions s ON s.session_id = r.session_id
    WHERE r.request_key = ${execution.requestKey} AND r.session_id = ${execution.sessionId}
      AND s.machine_id = ${execution.machine.machineId}
      AND json_extract(r.payload,'$._tag') != 'Command'
    ON CONFLICT(request_key) DO UPDATE SET
      model = CASE WHEN ${changed ? 1 : 0} = 1 THEN excluded.model ELSE execution_turn_details.model END,
      started_at = COALESCE(execution_turn_details.started_at,excluded.started_at),
      ended_at = COALESCE(execution_turn_details.ended_at,excluded.ended_at)`)
  return result
})
