import { Schema } from "effect"

const Timestamp = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
)
const Sequence = Schema.Int.check(
  Schema.isGreaterThan(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
)

export const Cursor = Schema.Struct({
  startedAt: Timestamp,
  sequence: Sequence,
})
export type Cursor = typeof Cursor.Type

export const Recent = Schema.Struct({
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
  before: Schema.optionalKey(Cursor),
})
export type Recent = typeof Recent.Type

export const Turn = Schema.Struct({
  id: Schema.NullOr(Schema.String),
  sessionId: Schema.NullOr(Schema.String),
  origin: Schema.NullOr(Schema.Literals(["message", "plugin"])),
  model: Schema.NullOr(Schema.String),
  outcome: Schema.NullOr(Schema.Literals(["answered", "failed", "stopped"])),
  startedAt: Timestamp,
  endedAt: Schema.NullOr(Timestamp),
})
export type Turn = typeof Turn.Type

export const Page = Schema.Struct({
  turns: Schema.Array(Turn),
  next: Schema.NullOr(Cursor),
})
export type Page = typeof Page.Type

export class ActivityUnavailable extends Schema.TaggedError<ActivityUnavailable>()(
  "ActivityUnavailable",
  {
    reason: Schema.Literals([
      "invalid_input",
      "unavailable",
      "invalid_metadata",
    ]),
  },
) {}
