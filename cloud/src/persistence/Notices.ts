import { and, eq, gt, sql, type SQL } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Clock, Context, Effect, Layer, Schema } from "effect"
import { connectionPolicies } from "../connections/schema.ts"
import { machines } from "../execution/Tables.ts"
import { D1Binding } from "../storage/D1.ts"
import { ConnectionOwner, ConnectionStore, ownedBy } from "./ConnectionStore.ts"
import * as M from "./Model.ts"
import { connectionOwners, noticeRecords as records } from "./schema.ts"

/** An executor may manage its own notice intents without delivering them. */
export const Producer = Schema.TaggedStruct("Producer", {
  workspaceId: M.Identifier,
  machineId: M.Identifier,
})
export interface Producer extends Schema.Schema.Type<typeof Producer> {}

/** Delivery authority or a separately approved, machine-scoped producer. */
export const NoticeActor = Schema.Union([Producer, ConnectionOwner])
export type NoticeActor = typeof NoticeActor.Type

const isProducer = Schema.is(Producer)

// Reuse this predicate at the write, so removing approval cannot race a
// previously authorized intent into storage. Connector ownership alone retains
// the existing combined-runtime permission until that connection is moved.
export const producerAllowed = (
  producer: {
    readonly workspaceId: string | SQL
    readonly machineId: string | SQL
  },
  connectionId: string | SQL,
) => sql`
  EXISTS (SELECT 1 FROM ${machines}
    WHERE ${machines.machineId} = ${producer.machineId} AND ${machines.revoked} = 0)
  AND EXISTS (SELECT 1 FROM ${connectionOwners}
    WHERE ${connectionOwners.workspaceId} = ${producer.workspaceId}
      AND ${connectionOwners.connectionId} = ${connectionId}
      AND ((${connectionOwners.connectorId} = ${producer.machineId}
          AND ${connectionOwners.ownershipGeneration} = 1)
        OR EXISTS (SELECT 1 FROM ${connectionPolicies}, json_each(${connectionPolicies.producerMachineIds})
          WHERE ${connectionPolicies.workspaceId} = ${producer.workspaceId}
            AND ${connectionPolicies.connectionId} = ${connectionId}
            AND json_each.value = ${producer.machineId})))`

const allowed = (actor: NoticeActor, connectionId: string) =>
  isProducer(actor)
    ? producerAllowed(actor, connectionId)
    : ownedBy(actor, connectionId)

const Timestamp = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Content = Schema.NonEmptyString.check(Schema.isMaxLength(8192))
const Event = Schema.Struct({
  plugin: M.Identifier,
  eventId: M.Identifier,
  actorId: M.Identifier,
})
const eventPrefix = "event:"
const eventKey = (event: typeof Event.Type) =>
  `${eventPrefix}${JSON.stringify([event.plugin, event.eventId])}`
export const Target = Schema.Struct({
  connectionId: M.Identifier,
  threadId: Schema.NonEmptyString.check(Schema.isMaxLength(1024)),
  direct: Schema.NullOr(Schema.Boolean),
})
export const Phase = Schema.Literals([
  "Pending",
  "Reserved",
  "Delivered",
  "NotDelivered",
  "Unknown",
  "Suppressed",
])
const Reservation = Schema.Struct({
  reservationId: M.Identifier,
  text: Content,
  target: Target,
})
export const Delivery = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("Pending") }),
  Schema.Struct({
    _tag: Schema.Literal("Suppressed"),
    reason: Schema.Literals(["recorded", "quiet"]),
  }),
  Schema.Struct({ _tag: Schema.Literal("Reserved"), ...Reservation.fields }),
  Schema.Struct({
    _tag: Schema.Literal("Observed"),
    ...Reservation.fields,
    result: Schema.Literals(["Delivered", "NotDelivered", "Unknown"]),
    evidence: Schema.NullOr(M.Identifier),
    historicalTimestampUnknown: Schema.optionalKey(Schema.Literal(true)),
  }),
])
export const Notice = Schema.Struct({
  scope: M.Scope,
  key: M.Identifier,
  revision: M.StoredRevision,
  generation: M.StoredRevision,
  holds: Schema.Boolean,
  recordedAt: Schema.NullOr(Timestamp),
  lastSentAt: Schema.NullOr(Timestamp),
  text: Content,
  target: Target,
  event: Schema.optionalKey(Event),
  attempts: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 })),
  delivery: Delivery,
})
export interface Notice extends Schema.Schema.Type<typeof Notice> {}
export const Address = Schema.Struct({
  scope: M.Scope,
  key: M.Identifier,
  connectionId: M.Identifier,
})
export const Intent = Schema.Struct({
  scope: M.Scope,
  key: M.Identifier,
  target: Target,
  text: Content,
  mode: Schema.Literals(["Raise", "Record"]),
})
/** Immutable event acceptance, not a receipt from the chat provider. */
export const Announcement = Schema.Struct({
  plugin: Event.fields.plugin,
  eventId: Event.fields.eventId,
  text: Content,
  target: Schema.Struct({
    connectionId: M.Identifier,
    threadId: Target.fields.threadId,
    actorId: Event.fields.actorId,
  }),
})
export const List = Schema.Struct({
  scope: M.Scope,
  connectionId: M.Identifier,
  phase: Phase,
  after: Schema.optionalKey(M.Identifier),
  limit: M.PageSize,
})
export const DeliveryCursor = Schema.Struct({
  scopeKind: Schema.Literals(["Machine", "Workspace"]),
  scopeOwner: M.Identifier,
  key: M.Identifier,
})
export const DeliveryList = Schema.Struct({
  connectionId: M.Identifier,
  phase: Schema.Literals(["Pending", "Reserved"]),
  after: Schema.optionalKey(DeliveryCursor),
  limit: M.PageSize,
})
export const Reserve = Schema.Struct({
  ...Address.fields,
  generation: M.StoredRevision,
  expectedRevision: M.StoredRevision,
  reservationId: M.Identifier,
})
export const Acknowledge = Schema.Struct({
  ...Address.fields,
  generation: M.StoredRevision,
  reservationId: M.Identifier,
  result: Schema.Literals(["Delivered", "NotDelivered", "Unknown"]),
})
export const Resolve = Schema.Struct({
  ...Address.fields,
  generation: M.StoredRevision,
  reservationId: M.Identifier,
  result: Schema.Literals(["Delivered", "NotDelivered"]),
  evidence: M.Identifier,
})
export type ReservationResult =
  | {
      readonly _tag: "Granted"
      readonly notice: Notice
      readonly dispatch: Schema.Schema.Type<typeof Reservation>
    }
  | {
      readonly _tag: "AlreadyReserved" | "AlreadyObserved"
      readonly notice: Notice
    }

export class Notices extends Context.Service<
  Notices,
  {
    readonly announce: (
      producer: typeof Producer.Type,
      input: typeof Announcement.Type,
    ) => Effect.Effect<Notice, M.PersistenceError>
    readonly recordIntent: (
      owner: NoticeActor,
      input: Schema.Schema.Type<typeof Intent>,
    ) => Effect.Effect<Notice, M.PersistenceError>
    readonly clear: (
      owner: NoticeActor,
      input: Schema.Schema.Type<typeof Address>,
    ) => Effect.Effect<Notice, M.PersistenceError>
    readonly get: (
      owner: NoticeActor,
      input: Schema.Schema.Type<typeof Address>,
    ) => Effect.Effect<Notice | null, M.PersistenceError>
    readonly list: (
      owner: NoticeActor,
      input: Schema.Schema.Type<typeof List>,
    ) => Effect.Effect<
      { readonly items: ReadonlyArray<Notice>; readonly next: string | null },
      M.PersistenceError
    >
    readonly deliveries: (
      owner: ConnectionOwner,
      input: typeof DeliveryList.Type,
    ) => Effect.Effect<
      {
        readonly items: ReadonlyArray<Notice>
        readonly next: typeof DeliveryCursor.Type | null
      },
      M.PersistenceError
    >
    readonly reserve: (
      owner: ConnectionOwner,
      input: Schema.Schema.Type<typeof Reserve>,
    ) => Effect.Effect<ReservationResult, M.PersistenceError>
    readonly acknowledge: (
      owner: ConnectionOwner,
      input: Schema.Schema.Type<typeof Acknowledge>,
    ) => Effect.Effect<Notice, M.PersistenceError>
    readonly resolve: (
      owner: ConnectionOwner,
      input: Schema.Schema.Type<typeof Resolve>,
    ) => Effect.Effect<Notice, M.PersistenceError>
  }
>()("chad/cloud/persistence/Notices") {}

const scopeColumns = (scope: M.Scope) => ({
  workspaceId: scope.workspaceId,
  scopeKind: scope._tag,
  scopeOwner: scope._tag === "Machine" ? scope.machineId : scope.workspaceId,
})
const scoped = (scope: M.Scope) => {
  const columns = scopeColumns(scope)
  return and(
    eq(records.workspaceId, columns.workspaceId),
    eq(records.scopeKind, columns.scopeKind),
    eq(records.scopeOwner, columns.scopeOwner),
  )
}
const phase = (notice: Notice): Schema.Schema.Type<typeof Phase> =>
  notice.delivery._tag === "Observed"
    ? notice.delivery.result
    : notice.delivery._tag
const same = (
  left: Schema.Schema.Type<typeof Target>,
  right: Schema.Schema.Type<typeof Target>,
) => JSON.stringify(left) === JSON.stringify(right)
const conflict = () => new M.PersistenceError({ reason: "conflict" })
const parseRow = Effect.fn("Notices.parseRow")(function* (
  row: typeof records.$inferSelect,
) {
  const notice = yield* M.readJson(Notice, row.record)
  const scope = scopeColumns(notice.scope)
  const delivery = notice.delivery
  if (
    row.workspaceId !== scope.workspaceId ||
    row.scopeKind !== scope.scopeKind ||
    row.scopeOwner !== scope.scopeOwner ||
    row.key !== notice.key ||
    row.connectionId !== notice.target.connectionId ||
    row.phase !== phase(notice) ||
    row.revision !== notice.revision ||
    notice.revision < notice.generation ||
    (notice.event !== undefined &&
      (notice.key !== eventKey(notice.event) ||
        !notice.holds ||
        notice.generation !== 1)) ||
    ((delivery._tag === "Reserved" || delivery._tag === "Observed") &&
      (notice.attempts === 0 ||
        delivery.target.connectionId !== notice.target.connectionId)) ||
    ((delivery._tag === "Pending" || delivery._tag === "Suppressed") &&
      notice.attempts !== 0) ||
    (delivery._tag === "Observed" &&
      delivery.result === "Delivered" &&
      notice.lastSentAt === null &&
      !(
        delivery.historicalTimestampUnknown === true &&
        delivery.evidence !== null &&
        /^import:[a-f0-9]{64}$/.test(delivery.evidence)
      ))
  )
    return yield* new M.PersistenceError({ reason: "corrupt_store" })
  return notice
})

export const decodeNoticeRecord = parseRow

export const layer = Layer.effect(
  Notices,
  Effect.gen(function* () {
    const db = drizzle(yield* D1Binding)
    const connections = yield* ConnectionStore
    const authorize = Effect.fn("Notices.authorize")(function* (
      raw: NoticeActor,
      scope: M.Scope,
      connectionId: string,
    ) {
      const owner = yield* M.decode(NoticeActor, raw)
      if (owner.workspaceId !== scope.workspaceId)
        return yield* new M.PersistenceError({ reason: "forbidden" })
      if (isProducer(owner)) {
        if (scope._tag !== "Machine" || scope.machineId !== owner.machineId)
          return yield* new M.PersistenceError({ reason: "forbidden" })
        const allowed = yield* M.query(() =>
          db
            .select({ connectorId: connectionOwners.connectorId })
            .from(connectionOwners)
            .where(
              and(
                eq(connectionOwners.workspaceId, owner.workspaceId),
                eq(connectionOwners.connectionId, connectionId),
                producerAllowed(owner, connectionId),
              ),
            )
            .limit(1),
        )
        if (allowed[0] === undefined)
          return yield* new M.PersistenceError({ reason: "forbidden" })
        return
      }
      yield* connections.authorize(owner, connectionId)
    })
    const get = Effect.fn("Notices.get")(function* (
      owner: NoticeActor,
      raw: Schema.Schema.Type<typeof Address>,
    ) {
      const input = yield* M.decode(Address, raw)
      yield* authorize(owner, input.scope, input.connectionId)
      const rows = yield* M.query(() =>
        db
          .select()
          .from(records)
          .where(
            and(
              scoped(input.scope),
              eq(records.key, input.key),
              allowed(owner, input.connectionId),
            ),
          )
          .limit(1),
      )
      if (rows[0] === undefined) return null
      const notice = yield* parseRow(rows[0])
      if (notice.target.connectionId !== input.connectionId)
        return yield* new M.PersistenceError({ reason: "forbidden" })
      return notice
    })
    const required = Effect.fn("Notices.required")(function* (
      owner: NoticeActor,
      input: Schema.Schema.Type<typeof Address>,
    ) {
      const notice = yield* get(owner, {
        scope: input.scope,
        key: input.key,
        connectionId: input.connectionId,
      })
      if (notice === null)
        return yield* new M.PersistenceError({ reason: "not_found" })
      return notice
    })
    const write = Effect.fn("Notices.write")(function* (
      owner: NoticeActor,
      before: Notice | null,
      candidate: Notice,
      extraApproval?: SQL,
    ) {
      const notice = yield* M.decode(Notice, candidate)
      const record = yield* M.encode(notice)
      const values = {
        ...scopeColumns(notice.scope),
        key: notice.key,
        connectionId: notice.target.connectionId,
        phase: phase(notice),
        revision: notice.revision,
        record,
      }
      const approval = and(
        allowed(owner, notice.target.connectionId),
        extraApproval,
      )
      const rows = yield* M.query(() => {
        if (before === null)
          return db
            .insert(records)
            .select(
              sql`SELECT ${values.workspaceId}, ${values.scopeKind},
              ${values.scopeOwner}, ${values.key}, ${values.connectionId},
              ${values.phase}, ${values.revision}, ${values.record}
              WHERE ${approval}`,
            )
            .onConflictDoNothing()
            .returning()
        return db
          .update(records)
          .set(values)
          .where(
            and(
              scoped(before.scope),
              eq(records.key, before.key),
              eq(records.revision, before.revision),
              approval,
            ),
          )
          .returning()
      })
      if (rows[0] === undefined) {
        yield* authorize(owner, notice.scope, notice.target.connectionId)
        return yield* conflict()
      }
      return yield* parseRow(rows[0])
    })
    const announce = Effect.fn("Notices.announce")(function* (
      rawProducer: typeof Producer.Type,
      raw: typeof Announcement.Type,
    ) {
      const producer = yield* M.decode(Producer, rawProducer)
      const input = yield* M.decode(Announcement, raw)
      if (input.plugin === "chad-command")
        return yield* new M.PersistenceError({ reason: "forbidden" })
      if (new TextEncoder().encode(input.text).length > 16384)
        return yield* new M.PersistenceError({ reason: "invalid_input" })
      const event = {
        plugin: input.plugin,
        eventId: input.eventId,
        actorId: input.target.actorId,
      }
      const key = yield* M.decode(M.Identifier, eventKey(event))
      const scope = {
        _tag: "Machine",
        workspaceId: producer.workspaceId,
        machineId: producer.machineId,
      } as const
      const target = yield* M.decode(Target, {
        connectionId: input.target.connectionId,
        threadId: `discord:${input.target.threadId}`,
        direct: null,
      })
      const approval = sql`
        EXISTS (SELECT 1 FROM ${machines}, json_each(${machines.capabilities})
          WHERE ${machines.machineId} = ${producer.machineId}
            AND ${machines.revoked} = 0 AND json_each.value = ${input.plugin})
        AND EXISTS (SELECT 1 FROM ${connectionPolicies}, json_each(${connectionPolicies.actorIds})
          WHERE ${connectionPolicies.workspaceId} = ${producer.workspaceId}
            AND ${connectionPolicies.connectionId} = ${target.connectionId}
            AND json_each.value = ${event.actorId})`
      const authorizeEvent = Effect.gen(function* () {
        yield* authorize(producer, scope, target.connectionId)
        const rows = yield* M.query(() =>
          db
            .select({ key: machines.machineId })
            .from(machines)
            .where(and(eq(machines.machineId, producer.machineId), approval))
            .limit(1),
        )
        if (rows[0] === undefined)
          return yield* new M.PersistenceError({ reason: "forbidden" })
      })
      yield* authorizeEvent
      const address = { scope, key, connectionId: target.connectionId }
      const replay = (notice: Notice) =>
        notice.text === input.text &&
        same(notice.target, target) &&
        notice.event?.plugin === event.plugin &&
        notice.event.eventId === event.eventId &&
        notice.event.actorId === event.actorId
          ? Effect.succeed(notice)
          : Effect.fail(conflict())
      const before = yield* get(producer, address)
      if (before !== null) return yield* replay(before)
      const now = yield* Clock.currentTimeMillis
      return yield* write(
        producer,
        null,
        {
          scope,
          key,
          target,
          event,
          text: input.text,
          revision: 1,
          generation: 1,
          holds: true,
          recordedAt: now,
          lastSentAt: null,
          attempts: 0,
          delivery: { _tag: "Pending" },
        },
        approval,
      ).pipe(
        Effect.catchTag("PersistenceError", (error) => {
          if (error.reason !== "conflict") return Effect.fail(error)
          return Effect.gen(function* () {
            yield* authorizeEvent
            const current = yield* get(producer, address)
            return current === null ? yield* conflict() : yield* replay(current)
          })
        }),
      )
    })
    const recordIntent = Effect.fn("Notices.recordIntent")(function* (
      owner: NoticeActor,
      raw: Schema.Schema.Type<typeof Intent>,
    ) {
      const input = yield* M.decode(Intent, raw)
      if (input.key.startsWith(eventPrefix)) return yield* conflict()
      if (new TextEncoder().encode(input.text).length > 16384)
        return yield* new M.PersistenceError({ reason: "invalid_input" })
      const before = yield* get(owner, {
        scope: input.scope,
        key: input.key,
        connectionId: input.target.connectionId,
      })
      if (before?.holds === true) {
        if (before.text === input.text && same(before.target, input.target))
          return before
        return yield* write(owner, before, {
          ...before,
          text: input.text,
          target: input.target,
          revision: before.revision + 1,
        })
      }
      if (
        before?.delivery._tag === "Reserved" ||
        (before?.delivery._tag === "Observed" &&
          before.delivery.result === "Unknown")
      )
        return yield* conflict()
      const now = yield* Clock.currentTimeMillis
      const quiet =
        before?.lastSentAt !== null &&
        before?.lastSentAt !== undefined &&
        now - before.lastSentAt < 86400000
      let delivery: Schema.Schema.Type<typeof Delivery> = { _tag: "Pending" }
      if (input.mode === "Record")
        delivery = { _tag: "Suppressed", reason: "recorded" }
      else if (quiet) delivery = { _tag: "Suppressed", reason: "quiet" }
      return yield* write(owner, before, {
        scope: input.scope,
        key: input.key,
        revision: (before?.revision ?? 0) + 1,
        generation: (before?.generation ?? 0) + 1,
        holds: true,
        recordedAt: now,
        lastSentAt: before?.lastSentAt ?? null,
        text: input.text,
        target: input.target,
        attempts: 0,
        delivery,
      }).pipe(
        Effect.catchTag("PersistenceError", (error) => {
          if (error.reason !== "conflict") return Effect.fail(error)
          return get(owner, {
            scope: input.scope,
            key: input.key,
            connectionId: input.target.connectionId,
          }).pipe(
            Effect.flatMap((current) =>
              current !== null &&
              current.holds &&
              current.text === input.text &&
              same(current.target, input.target)
                ? Effect.succeed(current)
                : Effect.fail(error),
            ),
          )
        }),
      )
    })
    const clear = Effect.fn("Notices.clear")(function* (
      owner: NoticeActor,
      raw: Schema.Schema.Type<typeof Address>,
    ) {
      const input = yield* M.decode(Address, raw)
      if (input.key.startsWith(eventPrefix)) return yield* conflict()
      const before = yield* required(owner, input)
      if (!before.holds) return before
      return yield* write(owner, before, {
        ...before,
        holds: false,
        revision: before.revision + 1,
      })
    })
    const list = Effect.fn("Notices.list")(function* (
      owner: NoticeActor,
      raw: Schema.Schema.Type<typeof List>,
    ) {
      const input = yield* M.decode(List, raw)
      yield* authorize(owner, input.scope, input.connectionId)
      const rows = yield* M.query(() =>
        db
          .select()
          .from(records)
          .where(
            and(
              scoped(input.scope),
              eq(records.connectionId, input.connectionId),
              eq(records.phase, input.phase),
              allowed(owner, input.connectionId),
              input.after === undefined
                ? undefined
                : gt(records.key, input.after),
            ),
          )
          .orderBy(records.key)
          .limit(input.limit + 1),
      )
      return M.page(
        yield* Effect.forEach(rows, parseRow),
        input.limit,
        (notice) => notice.key,
      )
    })
    const deliveries = Effect.fn("Notices.deliveries")(function* (
      rawOwner: ConnectionOwner,
      raw: typeof DeliveryList.Type,
    ) {
      const owner = yield* M.decode(ConnectionOwner, rawOwner)
      const input = yield* M.decode(DeliveryList, raw)
      yield* connections.authorize(owner, input.connectionId)
      const after = input.after
      const rows = yield* M.query(() =>
        db
          .select()
          .from(records)
          .where(
            and(
              eq(records.workspaceId, owner.workspaceId),
              eq(records.connectionId, input.connectionId),
              eq(records.phase, input.phase),
              ownedBy(owner, input.connectionId),
              after === undefined
                ? undefined
                : sql`(${records.scopeKind}, ${records.scopeOwner}, ${records.key})
                    > (${after.scopeKind}, ${after.scopeOwner}, ${after.key})`,
            ),
          )
          .orderBy(records.scopeKind, records.scopeOwner, records.key)
          .limit(input.limit + 1),
      )
      const items = yield* Effect.forEach(rows.slice(0, input.limit), parseRow)
      const last = rows[input.limit - 1]
      const next =
        rows.length > input.limit && last !== undefined
          ? yield* M.decode(
              DeliveryCursor,
              {
                scopeKind: last.scopeKind,
                scopeOwner: last.scopeOwner,
                key: last.key,
              },
              "corrupt_store",
            )
          : null
      return { items, next }
    })
    const reserve = Effect.fn("Notices.reserve")(function* (
      owner: ConnectionOwner,
      raw: Schema.Schema.Type<typeof Reserve>,
    ): Effect.fn.Return<ReservationResult, M.PersistenceError> {
      const input = yield* M.decode(Reserve, raw)
      const before = yield* required(owner, input)
      if (input.generation !== before.generation) return yield* conflict()
      if (
        before.delivery._tag === "Reserved" &&
        before.delivery.reservationId === input.reservationId
      )
        return { _tag: "AlreadyReserved", notice: before }
      if (
        before.delivery._tag === "Observed" &&
        before.delivery.reservationId === input.reservationId
      )
        return { _tag: "AlreadyObserved", notice: before }
      if (
        before.revision !== input.expectedRevision ||
        !before.holds ||
        before.attempts >= 2 ||
        !(
          before.delivery._tag === "Pending" ||
          (before.delivery._tag === "Observed" &&
            before.delivery.result === "NotDelivered")
        )
      )
        return yield* conflict()
      const dispatch = {
        reservationId: input.reservationId,
        target: before.target,
        text: before.text,
      }
      const notice = yield* write(owner, before, {
        ...before,
        revision: before.revision + 1,
        attempts: before.attempts + 1,
        delivery: {
          _tag: "Reserved",
          ...dispatch,
        },
      })
      return { _tag: "Granted", notice, dispatch }
    })
    const observe = Effect.fn("Notices.observe")(function* (
      owner: ConnectionOwner,
      input: Schema.Schema.Type<typeof Acknowledge>,
      evidence: string | null,
    ) {
      const before = yield* required(owner, input)
      if (before.generation !== input.generation) return yield* conflict()
      const current = before.delivery
      if (current._tag !== "Reserved" && current._tag !== "Observed")
        return yield* conflict()
      if (current.reservationId !== input.reservationId)
        return yield* conflict()
      if (current._tag === "Observed") {
        if (current.result === input.result && current.evidence === evidence)
          return before
        if (evidence === null || current.result !== "Unknown")
          return yield* conflict()
      }
      const now = yield* Clock.currentTimeMillis
      return yield* write(owner, before, {
        ...before,
        revision: before.revision + 1,
        lastSentAt: input.result === "Delivered" ? now : before.lastSentAt,
        delivery: {
          _tag: "Observed",
          reservationId: current.reservationId,
          target: current.target,
          text: current.text,
          result: input.result,
          evidence,
        },
      })
    })
    const acknowledge = Effect.fn("Notices.acknowledge")(function* (
      owner: ConnectionOwner,
      raw: Schema.Schema.Type<typeof Acknowledge>,
    ) {
      return yield* observe(owner, yield* M.decode(Acknowledge, raw), null)
    })
    const resolve = Effect.fn("Notices.resolve")(function* (
      owner: ConnectionOwner,
      raw: Schema.Schema.Type<typeof Resolve>,
    ) {
      const input = yield* M.decode(Resolve, raw)
      const { evidence, ...observation } = input
      return yield* observe(owner, observation, evidence)
    })
    return Notices.of({
      announce,
      recordIntent,
      clear,
      get,
      list,
      deliveries,
      reserve,
      acknowledge,
      resolve,
    })
  }),
)
