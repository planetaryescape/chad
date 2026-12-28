import { Schema } from "effect"
import { MachineId } from "../execution/Protocol.ts"
import { Identifier } from "../persistence/Model.ts"

const Count = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
)
const selector = { workspaceId: Schema.optionalKey(Identifier) }
export const StatusInput = Schema.Struct({
  ...selector,
  timezone: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
})
export const PluginInput = Schema.Struct({ ...selector, plugin: Identifier })
export const ForgetInput = Schema.Struct({
  ...selector,
  connection: Identifier,
})
export const MachineStatusInput = Schema.Struct({
  ...StatusInput.fields,
  machineId: MachineId,
})
export const MachinePluginInput = Schema.Struct({
  ...PluginInput.fields,
  machineId: MachineId,
})
export const MachineForgetInput = Schema.Struct({
  ...ForgetInput.fields,
  machineId: MachineId,
})
export const MachineRevokeInput = Schema.Struct({ machineId: MachineId })
export const Recent = Schema.Struct({
  failed: Schema.Array(Schema.Struct({ reason: Schema.String, count: Count })),
  last: Schema.Array(
    Schema.Struct({
      turn: Schema.String,
      reason: Schema.String,
      at: Schema.Number,
    }),
  ),
  today: Count,
  week: Count,
})
export const Status = Schema.Struct({
  recent: Recent,
  timers: Schema.Array(
    Schema.Struct({ plugin: Schema.String, count: Count, overdue: Count }),
  ),
})
export const Dropped = Schema.Struct({ keys: Schema.NullOr(Count) })
export const Purged = Schema.Struct({ count: Count })
export type StatusInput = typeof StatusInput.Type
export type PluginInput = typeof PluginInput.Type
export type ForgetInput = typeof ForgetInput.Type
export type Status = typeof Status.Type
export class AdminError extends Schema.TaggedError<AdminError>()("AdminError", {
  reason: Schema.Literals([
    "invalid_input",
    "forbidden",
    "not_found",
    "conflict",
    "workspace_required",
    "operator_required",
    "unavailable",
    "corrupt_store",
  ]),
}) {}
