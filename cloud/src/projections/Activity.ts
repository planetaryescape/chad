import { and, eq, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { alias } from "drizzle-orm/sqlite-core"
import { Context, Effect, Layer, Schema } from "effect"
import * as P from "../execution/Protocol.ts"
import { attempts, requests, sessions } from "../execution/schema.ts"
import { D1Binding } from "../storage/D1.ts"
import { sourceReceipts, turnDetails } from "../import/execution-schema.ts"
import * as Source from "../import/Source.ts"
import * as M from "./ActivityModel.ts"

export class Activity extends Context.Service<
  Activity,
  {
    readonly recent: (
      input: M.Recent,
    ) => Effect.Effect<M.Page, M.ActivityUnavailable>
    readonly recentForMachine: (
      machineId: P.MachineId,
      input: M.Recent,
    ) => Effect.Effect<M.Page, M.ActivityUnavailable>
  }
>()("chad/cloud/projections/Activity") {}

const Live = Schema.Struct({
  _tag: Schema.Literal("Live"),
  sessionId: P.SessionId,
  id: P.TurnId,
  attemptSessionId: P.SessionId,
  attemptTurnId: P.TurnId,
  latestSessionId: P.SessionId,
  latestTurnId: P.TurnId,
  state: P.Attempt.fields.state,
  payload: Schema.fromJsonString(P.RequestPayload),
  outcome: Schema.NullOr(Schema.fromJsonString(P.TurnOutcome)),
  model: M.Turn.fields.model,
  endedAt: M.Turn.fields.endedAt,
  origin: M.Turn.fields.origin,
  detailRequestKey: Schema.NullOr(P.RequestKey),
}).check(
  Schema.makeFilter(
    (row) =>
      row.sessionId === row.attemptSessionId &&
      row.sessionId === row.latestSessionId &&
      row.id === row.attemptTurnId &&
      row.id === row.latestTurnId &&
      (row.state === "Finished") === (row.outcome !== null),
  ),
)

const Binding = Schema.Struct({
  machineId: P.MachineId,
  threadId: P.ThreadId,
  target: Schema.Struct({
    connectionId: Schema.NonEmptyString,
    threadId: Schema.NonEmptyString,
    actorId: Schema.NonEmptyString,
    machineId: P.MachineId,
  }),
}).check(
  Schema.makeFilter(
    (binding) => binding.machineId === binding.target.machineId,
  ),
)

const Historical = Schema.Struct({
  _tag: Schema.Literal("Historical"),
  sourceKey: Schema.String,
  sessionId: Schema.NullOr(Schema.String),
  turnId: Schema.NullOr(Schema.String),
  receipt: Schema.Struct({
    native: Source.Turn,
    disposition: Schema.Literal("historical"),
    binding: Schema.NullOr(Binding),
  }),
}).check(
  Schema.makeFilter(
    (row) =>
      row.sourceKey === row.receipt.native.request_key &&
      row.sessionId === row.receipt.native.session_id &&
      row.turnId === row.receipt.native.turn_id,
  ),
)

const Row = Schema.Struct({
  sequence: M.Cursor.fields.sequence,
  startedAt: M.Cursor.fields.startedAt,
  value: Schema.fromJsonString(Schema.Union([Live, Historical])),
})

const outcomeOf = (outcome: P.TurnOutcome | null): M.Turn["outcome"] => {
  if (outcome === null) return null
  switch (outcome._tag) {
    case "Succeeded":
      return "answered"
    case "Failed":
      return "failed"
    case "Stopped":
      return "stopped"
  }
}

export const layer = Layer.effect(
  Activity,
  Effect.gen(function* () {
    const db = drizzle(yield* D1Binding)
    const latest = alias(attempts, "activity_latest")
    const firstRowid = sql<number>`${attempts}.rowid`
    const firstSequence = sql<number>`(${firstRowid} * 2)`
    const latestSequence = sql<number>`${latest}.rowid`
    const startedAt = sql<number>`CASE WHEN ${turnDetails.requestKey} IS NULL
      THEN ${attempts.createdAt} ELSE ${turnDetails.startedAt} END`
    const recent = Effect.fn("Activity.recent")(function* (
      input: M.Recent,
      machineId: P.MachineId | undefined,
    ) {
      const { limit, before } = yield* Schema.decodeUnknownEffect(M.Recent, {
        onExcessProperty: "error",
      })(input).pipe(
        Effect.mapError(
          () => new M.ActivityUnavailable({ reason: "invalid_input" }),
        ),
      )
      const live = db
        .select({
          sequence: firstSequence,
          startedAt,
          value: sql<string>`json_object(
                '_tag','Live',
                'sessionId',${requests.sessionId},'id',${requests.turnId},
                'attemptSessionId',${attempts.sessionId},'attemptTurnId',${attempts.turnId},
                'latestSessionId',${latest.sessionId},'latestTurnId',${latest.turnId},
                'state',${latest.state},'payload',${requests.payload},
                'outcome',${latest.outcome},'model',${turnDetails.model},
                'endedAt',${turnDetails.endedAt},'origin',${turnDetails.origin},
                'detailRequestKey',${turnDetails.requestKey})`,
        })
        .from(attempts)
        .innerJoin(requests, eq(requests.requestKey, attempts.requestKey))
        .innerJoin(sessions, eq(sessions.sessionId, requests.sessionId))
        .leftJoin(turnDetails, eq(turnDetails.requestKey, requests.requestKey))
        .innerJoin(
          latest,
          and(
            eq(latest.requestKey, requests.requestKey),
            sql`${latestSequence} = (
                     SELECT MAX(a.rowid) FROM ${attempts} a
                     WHERE a.request_key = ${requests.requestKey}
                     ${machineId === undefined ? sql`` : sql`AND a.machine_id = ${machineId}`}
                  )`,
          ),
        )
        .where(
          and(
            machineId === undefined
              ? undefined
              : eq(sessions.machineId, machineId),
            machineId === undefined
              ? undefined
              : eq(attempts.machineId, machineId),
            machineId === undefined
              ? undefined
              : eq(latest.machineId, machineId),
            sql`NOT EXISTS (
                    SELECT 1 FROM ${attempts} earlier
                    WHERE earlier.request_key = ${requests.requestKey}
                       AND earlier.rowid < ${firstRowid}
                       ${machineId === undefined ? sql`` : sql`AND earlier.machine_id = ${machineId}`}
                  )`,
          ),
        )
      const historical = db
        .select({
          sequence: sql<number>`(${sourceReceipts}.rowid * 2 + 1)`,
          startedAt: sql<number>`json_extract(${sourceReceipts.value},'$.native.started_at')`,
          value: sql<string>`json_object(
          '_tag','Historical','sourceKey',${sourceReceipts.sourceKey},
          'sessionId',${sourceReceipts.sessionId},'turnId',${sourceReceipts.turnId},
          'receipt',json(${sourceReceipts.value}))`,
        })
        .from(sourceReceipts)
        .where(
          and(
            sql`${sourceReceipts.kind} = 'turns'`,
            sql`NOT EXISTS (SELECT 1 FROM ${requests}
          WHERE ${requests.requestKey} = ${sourceReceipts.sourceKey})`,
            sql`json_extract(${sourceReceipts.value},'$.disposition') = 'historical'`,
            machineId === undefined
              ? undefined
              : sql`
          json_extract(${sourceReceipts.value},'$.binding.machineId') = ${machineId}
          AND json_extract(${sourceReceipts.value},'$.binding.target.machineId') = ${machineId}`,
          ),
        )
      const boundary =
        before === undefined
          ? sql``
          : sql`
        AND (startedAt < ${before.startedAt}
          OR (startedAt = ${before.startedAt} AND sequence < ${before.sequence}))`
      const rows = yield* Effect.tryPromise({
        try: () =>
          db.all(sql`WITH activity(sequence,startedAt,value) AS (
          ${live.getSQL()} UNION ALL ${historical.getSQL()}
        ) SELECT sequence,startedAt,value FROM activity
        WHERE startedAt IS NOT NULL ${boundary}
        ORDER BY startedAt DESC,sequence DESC LIMIT ${limit + 1}`),
        catch: () => new M.ActivityUnavailable({ reason: "unavailable" }),
      })
      const parsed = yield* Schema.decodeUnknownEffect(Schema.Array(Row))(
        rows,
      ).pipe(
        Effect.mapError(
          () => new M.ActivityUnavailable({ reason: "invalid_metadata" }),
        ),
      )
      const selected = parsed.slice(0, limit)
      const last = selected.at(-1)
      return {
        turns: selected.map(({ value: row, startedAt }): M.Turn => {
          if (row._tag === "Historical") {
            const native = row.receipt.native
            return {
              id: native.turn_id,
              sessionId: native.session_id,
              origin: native.origin,
              model: native.model,
              outcome: native.outcome,
              startedAt,
              endedAt: native.ended_at,
            }
          }
          const payloadOrigin =
            row.payload._tag === "Message" ? "message" : "plugin"
          return {
            id: row.id,
            sessionId: row.sessionId,
            origin: row.detailRequestKey === null ? payloadOrigin : row.origin,
            model: row.model,
            outcome: outcomeOf(row.outcome),
            startedAt,
            endedAt: row.endedAt,
          }
        }),
        next:
          parsed.length > limit && last !== undefined
            ? { startedAt: last.startedAt, sequence: last.sequence }
            : null,
      }
    })
    return Activity.of({
      recent: (input) => recent(input, undefined),
      recentForMachine: (machineId, input) => recent(input, machineId),
    })
  }),
)
