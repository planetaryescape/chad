import { Schema } from "effect"

const Timestamp = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
)

export const ActivityCursor = Schema.Struct({
  startedAt: Timestamp,
  sequence: Schema.Int.check(
    Schema.isGreaterThan(0),
    Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
  ),
})
export type ActivityCursor = typeof ActivityCursor.Type

export const ActivityTurn = Schema.Struct({
  id: Schema.NullOr(Schema.String),
  sessionId: Schema.NullOr(Schema.String),
  origin: Schema.NullOr(Schema.Literals(["message", "plugin"])),
  model: Schema.NullOr(Schema.String),
  outcome: Schema.NullOr(Schema.Literals(["answered", "failed", "stopped"])),
  startedAt: Timestamp,
  endedAt: Schema.NullOr(Timestamp),
})
export type ActivityTurn = typeof ActivityTurn.Type

export const ActivityPage = Schema.Struct({
  turns: Schema.Array(ActivityTurn),
  next: Schema.NullOr(ActivityCursor),
})
export type ActivityPage = typeof ActivityPage.Type
