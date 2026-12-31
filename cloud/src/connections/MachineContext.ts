import { and, eq, gt, sql, type SQL } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { alias } from "drizzle-orm/sqlite-core"
import { Context, Effect, Layer, Schema } from "effect"
import { cronJobs } from "../cron/schema.ts"
import { MachineId } from "../execution/Protocol.ts"
import { machines, sessions } from "../execution/Tables.ts"
import * as M from "../persistence/Model.ts"
import { producerAllowed } from "../persistence/Notices.ts"
import { connectionOwners, connectionRecords } from "../persistence/schema.ts"
import { D1Binding } from "../storage/D1.ts"
import { Policy } from "./Model.ts"
import { connectionPolicies } from "./schema.ts"

/** Discovery is credential-scoped; the caller cannot select another machine. */
export const Read = Schema.Struct({
  workspaceId: M.Identifier,
  after: Schema.optionalKey(M.Identifier),
  limit: M.PageSize,
})

/** Public metadata only. Revision zero denotes an unconfigured designation. */
export const Item = Schema.Struct({
  connectionId: M.Identifier,
  platform: Schema.Literal("discord"),
  actorIds: Policy.fields.actorIds,
  policyRevision: Schema.Union([Schema.Literal(0), M.StoredRevision]),
  ownershipGeneration: M.StoredRevision,
  canExecute: Schema.Boolean,
  canProduce: Schema.Boolean,
})

/** A keyset cursor over eligible designations, including an empty final page. */
export const Page = Schema.Struct({
  workspaceId: M.Identifier,
  machineId: MachineId,
  items: Schema.Array(Item),
  next: Schema.NullOr(M.Identifier),
})

type Candidate = {
  readonly machineId: string
  readonly workspaceId: string | SQL
}

// Cron targets carry a workspace and Discord thread, not a connection ID.
// They establish workspace-wide discovery relevance, never production authority.
// Live mappings retain pinned execution independently of the default target.
const executionRelevant = (
  machine: Candidate,
  connectionId: string | SQL,
) => sql`
  (EXISTS (SELECT 1 FROM ${connectionPolicies}
    WHERE ${connectionPolicies.workspaceId} = ${machine.workspaceId}
      AND ${connectionPolicies.connectionId} = ${connectionId}
      AND ${connectionPolicies.targetMachineId} = ${machine.machineId})
  OR (NOT EXISTS (SELECT 1 FROM ${connectionPolicies}
    WHERE ${connectionPolicies.workspaceId} = ${machine.workspaceId}
      AND ${connectionPolicies.connectionId} = ${connectionId}
      AND ${connectionPolicies.targetMachineId} IS NOT NULL)
    AND EXISTS (SELECT 1 FROM ${connectionOwners}
      WHERE ${connectionOwners.workspaceId} = ${machine.workspaceId}
        AND ${connectionOwners.connectionId} = ${connectionId}
        AND ${connectionOwners.connectorId} = ${machine.machineId}))
  OR EXISTS (SELECT 1 FROM ${sessions}
    JOIN ${connectionRecords}
      ON ${connectionRecords.workspaceId} = ${machine.workspaceId}
      AND ${connectionRecords.connectionId} = ${connectionId}
      AND ${connectionRecords.shardId} = 'timer-target/' || ${sessions.threadId}
    WHERE ${sessions.machineId} = ${machine.machineId} AND ${sessions.ended} = 0
      AND json_extract(${connectionRecords.resume}, '$._tag') = 'Json'
      AND json_extract(${connectionRecords.resume}, '$.content.version') = 1
      AND json_extract(${connectionRecords.resume}, '$.content.canonicalThreadId') = ${sessions.threadId}
      AND json_extract(${connectionRecords.resume}, '$.content.target.workspaceId') = ${machine.workspaceId}
      AND json_extract(${connectionRecords.resume}, '$.content.target.connectionId') = ${connectionId})
  OR EXISTS (SELECT 1 FROM ${cronJobs}
    WHERE ${cronJobs.workspaceId} = ${machine.workspaceId}
      AND ${cronJobs.targetMachineId} = ${machine.machineId}
      AND ${cronJobs.jobId} IS NOT NULL
      AND json_extract(${cronJobs.job}, '$.thread') LIKE 'discord:%'))`

/**
 * Shared discovery/admin workspace eligibility, not execution or production authority.
 * SQL-valued addresses must reference an outer alias, not the predicate's tables.
 */
export const machineEligible = (
  machine: Candidate,
  connectionId: string | SQL,
) =>
  sql`EXISTS (SELECT 1 FROM ${machines}
    WHERE ${machines.machineId} = ${machine.machineId} AND ${machines.revoked} = 0)
  AND EXISTS (SELECT 1 FROM ${connectionOwners}
    WHERE ${connectionOwners.workspaceId} = ${machine.workspaceId}
      AND ${connectionOwners.connectionId} = ${connectionId})
  AND (${producerAllowed(machine, connectionId)} OR ${executionRelevant(machine, connectionId)})`

/** Cloud-owned, secret-free context needed by an executor before plugin startup. */
export class MachineContext extends Context.Service<
  MachineContext,
  {
    readonly read: (
      machineId: MachineId,
      input: typeof Read.Type,
    ) => Effect.Effect<typeof Page.Type, M.PersistenceError>
  }
>()("chad/cloud/connections/MachineContext") {
  /** Two bounded reads per page; no per-item storage calls or resume projection. */
  static readonly layer = Layer.effect(
    MachineContext,
    Effect.gen(function* () {
      const db = drizzle(yield* D1Binding)
      const owner = alias(connectionOwners, "context_owner")
      return MachineContext.of({
        read: Effect.fn("MachineContext.read")(function* (rawMachineId, raw) {
          const machineId = yield* M.decode(MachineId, rawMachineId)
          const input = yield* M.decode(Read, raw)
          const machine = { workspaceId: input.workspaceId, machineId }
          const connectionId = sql`${owner.connectionId}`
          const eligible = machineEligible(machine, connectionId)
          const authorized = yield* M.query(() =>
            db
              .select({ connectionId: owner.connectionId })
              .from(owner)
              .where(and(eq(owner.workspaceId, input.workspaceId), eligible))
              .limit(1),
          )
          if (authorized.length === 0)
            return yield* new M.PersistenceError({ reason: "forbidden" })
          const rows = yield* M.query(() =>
            db
              .select({
                connectionId: owner.connectionId,
                ownershipGeneration: owner.ownershipGeneration,
                actorIds: sql<string>`COALESCE(${connectionPolicies.actorIds}, '[]')`,
                policyRevision: sql<number>`COALESCE(${connectionPolicies.revision}, 0)`,
                canExecute: sql<number>`CASE WHEN ${executionRelevant(machine, connectionId)} THEN 1 ELSE 0 END`,
                canProduce: sql<number>`CASE WHEN ${producerAllowed(machine, connectionId)} THEN 1 ELSE 0 END`,
              })
              .from(owner)
              .leftJoin(
                connectionPolicies,
                and(
                  eq(connectionPolicies.workspaceId, owner.workspaceId),
                  eq(connectionPolicies.connectionId, owner.connectionId),
                ),
              )
              .where(
                and(
                  eq(owner.workspaceId, input.workspaceId),
                  eligible,
                  input.after === undefined
                    ? undefined
                    : gt(owner.connectionId, input.after),
                ),
              )
              .orderBy(owner.connectionId)
              .limit(input.limit + 1),
          )
          const page = M.page(rows, input.limit, (row) => row.connectionId)
          const items = yield* Effect.forEach(
            page.items,
            Effect.fnUntraced(function* (row) {
              return yield* M.decode(
                Item,
                {
                  connectionId: row.connectionId,
                  platform: "discord",
                  actorIds: yield* M.readJson(
                    Policy.fields.actorIds,
                    row.actorIds,
                  ),
                  policyRevision: row.policyRevision,
                  ownershipGeneration: row.ownershipGeneration,
                  canExecute: row.canExecute === 1,
                  canProduce: row.canProduce === 1,
                },
                "corrupt_store",
              )
            }),
          )
          return {
            workspaceId: input.workspaceId,
            machineId,
            items,
            next: page.next,
          }
        }),
      })
    }),
  )
}
