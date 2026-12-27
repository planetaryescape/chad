import { sql } from "drizzle-orm"
import {
  check,
  index,
  integer,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core"

export const recordingDevices = sqliteTable(
  "recording_devices",
  {
    id: text("id").primaryKey().notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    deviceName: text("device_name").notNull(),
    state: text("state").notNull(),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    approvedAt: integer("approved_at"),
    revokedAt: integer("revoked_at"),
  },
  (table) => [
    check(
      "recording_devices_state_check",
      sql`${table.state} IN ('pending', 'approved', 'revoked')`,
    ),
    index("recording_devices_state_expiry").on(table.state, table.expiresAt),
  ],
)

export const recordingPairRate = sqliteTable(
  "recording_pair_rate",
  {
    id: integer("id").primaryKey(),
    windowStartedAt: integer("window_started_at").notNull(),
    attempts: integer("attempts").notNull(),
    lastAttemptId: text("last_attempt_id").notNull(),
  },
  (table) => [
    check("recording_pair_rate_id_check", sql`${table.id} = 1`),
    check("recording_pair_rate_attempts_check", sql`${table.attempts} >= 0`),
  ],
)

export const recordings = sqliteTable(
  "recordings",
  {
    id: text("id").primaryKey().notNull(),
    sha256: text("sha256").notNull(),
    bytes: integer("bytes").notNull(),
    kind: text("kind").notNull(),
    createdAt: integer("created_at").notNull(),
    linkedID: text("linked_id"),
    contentType: text("content_type").notNull(),
    state: text("state").notNull(),
    backedUpAt: integer("backed_up_at"),
  },
  (table) => [
    check(
      "recordings_bytes_check",
      sql`${table.bytes} > 0 AND ${table.bytes} <= 67108864`,
    ),
    check(
      "recordings_kind_check",
      sql`${table.kind} IN ('reminder', 'note', 'append', 'memo')`,
    ),
    check(
      "recordings_content_type_check",
      sql`${table.contentType} IN ('audio/wav', 'audio/mp4')`,
    ),
    check(
      "recordings_state_check",
      sql`${table.state} IN ('uploading', 'committed', 'deleted')`,
    ),
  ],
)
