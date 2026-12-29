import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core"

/** Events kept per source; a phone further behind refetches the snapshot. */
export const retainedEvents = 1024

/** The stored form of a source event, as the Yielded Sync runtime writes it. */
export const storedEvent = (payload: unknown) =>
  JSON.stringify({ namespace: "$source", payload })

/** One row per initialized sync source: its authority and current cursor. */
export const syncSources = sqliteTable("sync_sources", {
  kind: text("kind").primaryKey(),
  generation: text("generation").notNull(),
  cursor: integer("cursor").notNull(),
  schemaVersion: integer("schema_version").notNull(),
  stateVersions: text("state_versions").notNull(),
})

/** Committed events, retained for catch-up; older ones are pruned. */
export const syncEvents = sqliteTable(
  "sync_events",
  {
    kind: text("kind").notNull(),
    cursor: integer("cursor").notNull(),
    actorId: text("actor_id").notNull(),
    commandId: text("command_id").notNull(),
    event: text("event").notNull(),
  },
  (table) => [primaryKey({ columns: [table.kind, table.cursor] })],
)

/** Durable outcomes of sync commands, so a retried command never reapplies. */
export const syncReceipts = sqliteTable(
  "sync_receipts",
  {
    kind: text("kind").notNull(),
    actorId: text("actor_id").notNull(),
    commandId: text("command_id").notNull(),
    generation: text("generation").notNull(),
    fingerprint: text("fingerprint").notNull(),
    command: text("command").notNull(),
    outcome: text("outcome").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.kind, table.actorId, table.commandId] }),
  ],
)
