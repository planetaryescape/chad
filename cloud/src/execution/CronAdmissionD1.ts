import { sql } from "drizzle-orm"
import { Effect, Schema } from "effect"
import { cronJobs } from "../cron/schema.ts"
import { connectionOwners, connectionRecords } from "../persistence/schema.ts"
import { ExecutionError } from "./Errors.ts"
import type * as P from "./Protocol.ts"

const Identity = Schema.Struct({
  name: Schema.NonEmptyString,
  label: Schema.NonEmptyString,
  scheduledAt: Schema.optionalKey(Schema.Int),
})

export const cronAdmissionGuard = Effect.fn("CronAdmission.guard")(function* (
  session: P.Session,
  payload: typeof P.RequestPayload.Type,
) {
  if (payload._tag !== "Plugin" || payload.plugin !== "cron") return null
  const identity = yield* Schema.decodeUnknownEffect(Identity)(
    payload.input,
  ).pipe(Effect.mapError(() => new ExecutionError({ reason: "Forbidden" })))
  const enabled =
    identity.scheduledAt === undefined ? sql`1` : sql`${cronJobs.enabled} = 1`
  return sql`EXISTS (
    SELECT 1 FROM ${cronJobs}
    INNER JOIN ${connectionRecords}
      ON ${connectionRecords.workspaceId} = ${cronJobs.workspaceId}
    INNER JOIN ${connectionOwners}
      ON ${connectionOwners.workspaceId} = ${connectionRecords.workspaceId}
      AND ${connectionOwners.connectionId} = ${connectionRecords.connectionId}
      AND ${connectionOwners.connectorId} = ${connectionRecords.connectorId}
    WHERE ${connectionRecords.shardId} = ${`timer-target/${session.threadId}`}
      AND json_extract(${connectionRecords.resume}, '$.content.canonicalThreadId') = ${session.threadId}
      AND json_extract(${connectionRecords.resume}, '$.content.target.workspaceId') = ${cronJobs.workspaceId}
      AND json_extract(${connectionRecords.resume}, '$.content.target.connectionId') = ${connectionRecords.connectionId}
      AND json_extract(${cronJobs.job}, '$.thread') =
        'discord:' || json_extract(${connectionRecords.resume}, '$.content.target.threadId')
      AND ${cronJobs.name} = ${identity.label}
      AND ${cronJobs.jobId} IS NOT NULL
      AND ${identity.name} = ${cronJobs.name} || '#' || ${cronJobs.jobId}
      AND ${cronJobs.targetMachineId} = ${session.machineId}
      AND ${enabled}
  )`
})
