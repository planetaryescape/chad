import { Cron, DateTime, Option, Result, Schema } from "effect"
import * as P from "../execution/Protocol.ts"
import * as M from "../persistence/Model.ts"

export const Timezone = Schema.NonEmptyString.check(
  Schema.isMaxLength(256),
  Schema.makeFilter((value) => Option.isSome(DateTime.zoneMakeNamed(value))),
)
const Time = Schema.Number.check(
  Schema.isBetween({ minimum: -8640000000000000, maximum: 8640000000000000 }),
)
export const Job = Schema.Struct({
  name: Schema.NonEmptyString,
  prompt: Schema.String,
  at: Schema.optionalKey(Time),
  cron: Schema.optionalKey(
    Schema.NonEmptyString.check(Schema.isMaxLength(512)),
  ),
  timezone: Schema.optionalKey(Timezone),
  thread: Schema.NonEmptyString.check(Schema.isMaxLength(2048)),
  enabled: Schema.Boolean,
  notify: Schema.Boolean,
  owner: Schema.optionalKey(Schema.String),
  failures: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  pausedBy: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4096))),
  id: Schema.NonEmptyString,
  started: Schema.optionalKey(Schema.Struct({ turn: M.Identifier, at: Time })),
  announcements: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        eventId: Schema.NonEmptyString,
        thread: Schema.NonEmptyString.check(Schema.isMaxLength(2048)),
        text: Schema.NonEmptyString,
      }),
    ),
  ),
}).check(
  Schema.makeFilter(
    (job) =>
      (job.at === undefined) !== (job.cron === undefined) &&
      (job.cron === undefined ||
        (job.cron.trim().split(/\s+/).length === 5 &&
          Result.isSuccess(Cron.parse(job.cron, job.timezone ?? "UTC")))),
  ),
)
export interface Job extends Schema.Schema.Type<typeof Job> {}
export const Address = Schema.Struct({
  workspaceId: M.Identifier,
  name: Schema.NonEmptyString,
})
export const Definition = Schema.Struct({
  workspaceId: M.Identifier,
  targetMachineId: P.MachineId,
  timezone: Timezone,
  job: Job,
})
export interface Definition extends Schema.Schema.Type<typeof Definition> {}
export const CronRecord = Schema.Struct({
  version: Schema.Literal(1),
  ...Address.fields,
  revision: M.StoredRevision,
  targetMachineId: P.MachineId,
  timezone: Timezone,
  job: Schema.NullOr(Job),
})
export interface CronRecord extends Schema.Schema.Type<typeof CronRecord> {}
export const Save = Schema.Struct({
  ...Definition.fields,
  name: Schema.NonEmptyString,
  expectedRevision: M.Revision,
})
export const Remove = Schema.Struct({
  ...Address.fields,
  expectedRevision: M.StoredRevision,
})
export const Retarget = Schema.Struct({
  ...Remove.fields,
  targetMachineId: P.MachineId,
})
export const List = Schema.Struct({
  workspaceId: M.Identifier,
  after: Schema.optionalKey(M.Identifier),
  limit: M.PageSize,
  targetMachineId: Schema.optionalKey(P.MachineId),
})
export const Assigned = Schema.Struct({
  ...Address.fields,
  jobId: Schema.NonEmptyString,
})
export const CanRun = Schema.Struct({
  ...Assigned.fields,
  targetMachineId: P.MachineId,
  requireEnabled: Schema.optionalKey(Schema.Boolean),
})
export const Actor = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("Owner") }),
  Schema.Struct({
    _tag: Schema.Literal("Interactive"),
    machineId: P.MachineId,
    execution: P.ExecutionRef,
  }),
  Schema.Struct({ _tag: Schema.Literal("Background"), machineId: P.MachineId }),
])
export type Actor = Schema.Schema.Type<typeof Actor>
export class CronError extends Schema.TaggedError<CronError>()("CronError", {
  reason: Schema.Literals([
    "invalid_input",
    "not_found",
    "conflict",
    "forbidden",
    "busy",
    "session_assignment_required",
    "storage",
    "corrupt_store",
  ]),
}) {}
