import { Schema } from "effect"
import { Id } from "../executor/Protocol.ts"

const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const Target = Schema.Struct({
  connectionId: Id,
  threadId: Schema.String,
  direct: Schema.NullOr(Schema.Boolean),
})
const Reservation = {
  reservationId: Id,
  text: Schema.String,
  target: Target,
}
export const Notice = Schema.Struct({
  scope: Schema.Union([
    Schema.TaggedStruct("Machine", { workspaceId: Id, machineId: Id }),
    Schema.TaggedStruct("Workspace", { workspaceId: Id }),
  ]),
  key: Id,
  revision: Revision,
  generation: Revision,
  holds: Schema.Boolean,
  recordedAt: Schema.NullOr(Schema.Number),
  lastSentAt: Schema.NullOr(Schema.Number),
  text: Schema.String,
  target: Target,
  attempts: Schema.Int,
  delivery: Schema.Union([
    Schema.TaggedStruct("Pending", {}),
    Schema.TaggedStruct("Suppressed", {
      reason: Schema.Literals(["recorded", "quiet"]),
    }),
    Schema.TaggedStruct("Reserved", Reservation),
    Schema.TaggedStruct("Observed", {
      ...Reservation,
      result: Schema.Literals(["Delivered", "NotDelivered", "Unknown"]),
      evidence: Schema.NullOr(Id),
    }),
  ]),
})
export const Reserved = Schema.Union([
  Schema.TaggedStruct("Granted", {
    notice: Notice,
    dispatch: Schema.Struct(Reservation),
  }),
  Schema.TaggedStruct("AlreadyReserved", { notice: Notice }),
  Schema.TaggedStruct("AlreadyObserved", { notice: Notice }),
])
