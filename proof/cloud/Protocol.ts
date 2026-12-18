import { DateTime, PrimaryKey, Schema } from "effect"
import { ClusterSchema, DeliverAt, Entity } from "effect/cluster"
import { Rpc } from "effect/rpc"

export class RecordOccurrence extends Schema.Class<RecordOccurrence>(
  "chad/proof/RecordOccurrence",
)({
  key: Schema.String,
  at: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
}) {
  [PrimaryKey.symbol]() {
    return this.key
  }

  [DeliverAt.symbol]() {
    return DateTime.makeUnsafe(this.at)
  }
}

export const Occurrences = Entity.make("ChadCloudProof", [
  Rpc.make("record", {
    payload: RecordOccurrence,
    success: Schema.Int,
  }).annotate(ClusterSchema.Persisted, true),
  Rpc.make("count", { success: Schema.Int }),
])
