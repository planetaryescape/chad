import { Context, Effect, Layer, Schema } from "effect"
import { SqlClient } from "effect/sql"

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

export class Unavailable extends Schema.TaggedError<Unavailable>()(
  "ActivityUnavailable",
  {
    reason: Schema.Literals([
      "invalid_input",
      "unavailable",
      "invalid_metadata",
    ]),
  },
) {}

export class Activity extends Context.Service<
  Activity,
  {
    readonly recent: (input: Recent) => Effect.Effect<Page, Unavailable>
  }
>()("chad/Activity") {}

const Row = Turn.mapFields((fields) => ({
  ...fields,
  sequence: Sequence,
}))

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const recent = Effect.fn("Activity.recent")(function* (input: Recent) {
    const { limit, before } = yield* Schema.decodeEffect(Recent)(input).pipe(
      Effect.mapError(() => new Unavailable({ reason: "invalid_input" })),
    )
    const boundary =
      before === undefined
        ? sql``
        : sql`AND (started_at < ${before.startedAt} OR (started_at = ${before.startedAt} AND rowid < ${before.sequence}))`
    const rows = yield* sql`
      SELECT rowid AS sequence, turn_id AS id, session_id AS sessionId,
        origin, model, outcome, started_at AS startedAt, ended_at AS endedAt
      FROM turns
      WHERE started_at IS NOT NULL ${boundary}
      ORDER BY started_at DESC, rowid DESC
      LIMIT ${limit + 1}
    `.pipe(Effect.mapError(() => new Unavailable({ reason: "unavailable" })))
    const parsed = yield* Schema.decodeUnknownEffect(Schema.Array(Row))(
      rows,
    ).pipe(
      Effect.mapError(() => new Unavailable({ reason: "invalid_metadata" })),
    )
    const selected = parsed.slice(0, limit)
    const last = selected.at(-1)
    const next =
      parsed.length > limit && last !== undefined
        ? { startedAt: last.startedAt, sequence: last.sequence }
        : null
    return {
      turns: selected.map(
        ({ id, sessionId, origin, model, outcome, startedAt, endedAt }) => ({
          id,
          sessionId,
          origin,
          model,
          outcome,
          startedAt,
          endedAt,
        }),
      ),
      next,
    }
  })
  return Activity.of({ recent })
})

export const layer = Layer.effect(Activity, make)
