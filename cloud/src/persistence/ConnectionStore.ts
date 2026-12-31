import { and, eq, gt, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Context, Effect, Layer, Schema } from "effect"
import { D1Binding } from "../storage/D1.ts"
import * as M from "./Model.ts"
import { connectionOwners, connectionRecords as records } from "./schema.ts"

export const ConnectionOwner = Schema.Struct({
  workspaceId: M.Identifier,
  connectorId: M.Identifier,
  // An absent generation is the original tenure, never the current tenure.
  ownershipGeneration: Schema.optionalKey(M.StoredRevision),
})
export interface ConnectionOwner extends Schema.Schema.Type<
  typeof ConnectionOwner
> {}

/** Rechecked inside each SQL read/write, after any earlier authorization read. */
export const ownedBy = (owner: ConnectionOwner, connectionId: string) => sql`
  EXISTS (SELECT 1 FROM ${connectionOwners}
    WHERE ${connectionOwners.workspaceId} = ${owner.workspaceId}
      AND ${connectionOwners.connectionId} = ${connectionId}
      AND ${connectionOwners.connectorId} = ${owner.connectorId}
      AND ${connectionOwners.ownershipGeneration} = ${owner.ownershipGeneration ?? 1})`

export const Address = Schema.Struct({
  connectionId: M.Identifier,
  shardId: M.Identifier,
})
export const Mutation = Schema.Struct({
  ...Address.fields,
  expectedRevision: M.Revision,
  resume: Schema.NullOr(M.Payload),
})
export const List = Schema.Struct({
  connectionId: M.Identifier,
  after: Schema.optionalKey(M.Identifier),
  limit: M.PageSize,
})
export const ConnectionRecord = Schema.Struct({
  ...Address.fields,
  revision: M.StoredRevision,
  resume: Schema.NullOr(M.Payload),
})
export interface ConnectionRecord extends Schema.Schema.Type<
  typeof ConnectionRecord
> {}

export class ConnectionStore extends Context.Service<
  ConnectionStore,
  {
    readonly authorize: (
      owner: ConnectionOwner,
      connectionId: string,
    ) => Effect.Effect<void, M.PersistenceError>
    readonly designate: (
      owner: ConnectionOwner,
      input: { readonly connectionId: string },
    ) => Effect.Effect<void, M.PersistenceError>
    readonly get: (
      owner: ConnectionOwner,
      input: Schema.Schema.Type<typeof Address>,
    ) => Effect.Effect<ConnectionRecord | null, M.PersistenceError>
    readonly update: (
      owner: ConnectionOwner,
      input: Schema.Schema.Type<typeof Mutation>,
    ) => Effect.Effect<ConnectionRecord, M.PersistenceError>
    readonly list: (
      owner: ConnectionOwner,
      input: Schema.Schema.Type<typeof List>,
    ) => Effect.Effect<
      {
        readonly items: ReadonlyArray<ConnectionRecord>
        readonly next: string | null
      },
      M.PersistenceError
    >
  }
>()("chad/cloud/persistence/ConnectionStore") {}

const parseRow = Effect.fn("ConnectionStore.parseRow")(function* (
  row: typeof records.$inferSelect,
) {
  return yield* M.decode(
    ConnectionRecord,
    {
      connectionId: row.connectionId,
      shardId: row.shardId,
      revision: row.revision,
      resume: yield* M.readJson(Schema.NullOr(M.Payload), row.resume),
    },
    "corrupt_store",
  )
})

export const layer = Layer.effect(
  ConnectionStore,
  Effect.gen(function* () {
    const db = drizzle(yield* D1Binding)
    const Connection = Schema.Struct({ connectionId: M.Identifier })
    const authorize = Effect.fn("ConnectionStore.authorize")(function* (
      owner: ConnectionOwner,
      connectionId: string,
    ) {
      const rows = yield* M.query(() =>
        db
          .select()
          .from(connectionOwners)
          .where(
            and(
              eq(connectionOwners.workspaceId, owner.workspaceId),
              eq(connectionOwners.connectionId, connectionId),
            ),
          )
          .limit(1),
      )
      const row = rows[0]
      if (row === undefined)
        return yield* new M.PersistenceError({ reason: "not_found" })
      const stored = yield* M.decode(
        Schema.Struct({
          ...ConnectionOwner.fields,
          ownershipGeneration: M.StoredRevision,
          connectionId: M.Identifier,
        }),
        row,
        "corrupt_store",
      )
      if (
        stored.connectorId !== owner.connectorId ||
        stored.ownershipGeneration !== (owner.ownershipGeneration ?? 1)
      )
        return yield* new M.PersistenceError({ reason: "forbidden" })
    })
    const designate = Effect.fn("ConnectionStore.designate")(function* (
      rawOwner: ConnectionOwner,
      raw: { readonly connectionId: string },
    ) {
      const owner = yield* M.decode(ConnectionOwner, rawOwner)
      const input = yield* M.decode(Connection, raw)
      if ((owner.ownershipGeneration ?? 1) !== 1)
        return yield* new M.PersistenceError({ reason: "forbidden" })
      yield* M.query(() =>
        db
          .insert(connectionOwners)
          .values({
            ...owner,
            connectionId: input.connectionId,
          })
          .onConflictDoNothing()
          .run(),
      )
      yield* authorize(owner, input.connectionId)
    })
    const get = Effect.fn("ConnectionStore.get")(function* (
      rawOwner: ConnectionOwner,
      raw: Schema.Schema.Type<typeof Address>,
    ) {
      const owner = yield* M.decode(ConnectionOwner, rawOwner)
      const input = yield* M.decode(Address, raw)
      yield* authorize(owner, input.connectionId)
      const rows = yield* M.query(() =>
        db
          .select()
          .from(records)
          .where(
            and(
              eq(records.workspaceId, owner.workspaceId),
              eq(records.connectionId, input.connectionId),
              eq(records.shardId, input.shardId),
              ownedBy(owner, input.connectionId),
            ),
          )
          .limit(1),
      )
      const row = rows[0]
      if (row === undefined) return null
      if (row.connectorId !== owner.connectorId)
        return yield* new M.PersistenceError({ reason: "forbidden" })
      return yield* parseRow(row)
    })
    const update = Effect.fn("ConnectionStore.update")(function* (
      rawOwner: ConnectionOwner,
      raw: Schema.Schema.Type<typeof Mutation>,
    ) {
      const owner = yield* M.decode(ConnectionOwner, rawOwner)
      const input = yield* M.decode(Mutation, raw)
      // This namespace belongs to the cloud command policy, never connector resume state.
      if (input.shardId.startsWith("mention-policy/"))
        return yield* new M.PersistenceError({ reason: "forbidden" })
      yield* authorize(owner, input.connectionId)
      const resume = yield* M.encode(input.resume)
      const rows = yield* M.query(() => {
        if (input.expectedRevision === 0)
          return db
            .insert(records)
            .select(
              sql`SELECT ${owner.workspaceId}, ${input.connectionId},
              ${input.shardId}, ${owner.connectorId}, 1, ${resume}
              WHERE ${ownedBy(owner, input.connectionId)}`,
            )
            .onConflictDoNothing()
            .returning()
        return db
          .update(records)
          .set({
            resume,
            revision: input.expectedRevision + 1,
          })
          .where(
            and(
              eq(records.workspaceId, owner.workspaceId),
              eq(records.connectorId, owner.connectorId),
              eq(records.connectionId, input.connectionId),
              eq(records.shardId, input.shardId),
              eq(records.revision, input.expectedRevision),
              ownedBy(owner, input.connectionId),
            ),
          )
          .returning()
      })
      if (rows[0] === undefined) {
        yield* get(owner, {
          connectionId: input.connectionId,
          shardId: input.shardId,
        })
        return yield* new M.PersistenceError({ reason: "conflict" })
      }
      return yield* parseRow(rows[0])
    })
    const list = Effect.fn("ConnectionStore.list")(function* (
      rawOwner: ConnectionOwner,
      raw: Schema.Schema.Type<typeof List>,
    ) {
      const owner = yield* M.decode(ConnectionOwner, rawOwner)
      const input = yield* M.decode(List, raw)
      yield* authorize(owner, input.connectionId)
      const rows = yield* M.query(() =>
        db
          .select()
          .from(records)
          .where(
            and(
              eq(records.workspaceId, owner.workspaceId),
              eq(records.connectorId, owner.connectorId),
              eq(records.connectionId, input.connectionId),
              ownedBy(owner, input.connectionId),
              input.after === undefined
                ? undefined
                : gt(records.shardId, input.after),
            ),
          )
          .orderBy(records.shardId)
          .limit(input.limit + 1),
      )
      return M.page(
        yield* Effect.forEach(rows, parseRow),
        input.limit,
        (row) => row.shardId,
      )
    })
    return ConnectionStore.of({ authorize, designate, get, update, list })
  }),
)
