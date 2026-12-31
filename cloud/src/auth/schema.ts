import { sql } from "drizzle-orm"
import { check, integer, sqliteTable, text } from "drizzle-orm/sqlite-core"

export const clientCredentials = sqliteTable(
  "client_credentials",
  {
    clientId: text("client_id").primaryKey(),
    name: text("name").notNull(),
    credentialHash: text("credential_hash").notNull(),
    grants: text("grants").notNull(),
    revoked: integer("revoked", { mode: "boolean" }).notNull().default(false),
    revokedAt: integer("revoked_at"),
    expiresAt: integer("expires_at").notNull(),
    revision: integer("revision").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    check("client_credentials_revision", sql`${table.revision} > 0`),
    check("client_credentials_expiry", sql`${table.expiresAt} >= 0`),
    check(
      "client_credentials_revocation",
      sql`(${table.revoked} = 0 AND ${table.revokedAt} IS NULL) OR (${table.revoked} = 1 AND ${table.revokedAt} IS NOT NULL)`,
    ),
  ],
)

export const workerPairs = sqliteTable(
  "worker_pairs",
  {
    id: text("id").primaryKey(),
    code: text("code").notNull().unique(),
    machineId: text("machine_id").notNull(),
    name: text("name").notNull(),
    capabilities: text("capabilities").notNull(),
    approvedCapabilities: text("approved_capabilities").notNull().default("[]"),
    credentialHash: text("credential_hash").notNull(),
    state: text("state").notNull(),
    expiresAt: integer("expires_at").notNull(),
    revision: integer("revision").notNull(),
    connector: text("connector"),
  },
  (table) => [
    check(
      "worker_pairs_state",
      sql`${table.state} IN ('Pending', 'Approved', 'Collected', 'Denied')`,
    ),
    check("worker_pairs_revision", sql`${table.revision} > 0`),
  ],
)

export const workerPairRate = sqliteTable(
  "worker_pair_rate",
  {
    id: integer("id").primaryKey(),
    windowStartedAt: integer("window_started_at").notNull(),
    attempts: integer("attempts").notNull(),
    lastAttemptId: text("last_attempt_id").notNull(),
  },
  (table) => [check("worker_pair_rate_singleton", sql`${table.id} = 1`)],
)
