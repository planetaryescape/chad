import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core"
import { requests, sessions } from "../execution/Tables.ts"

export const turnDetails = sqliteTable("execution_turn_details", {
  requestKey: text("request_key")
    .primaryKey()
    .references(() => requests.requestKey),
  model: text("model"),
  startedAt: integer("started_at"),
  endedAt: integer("ended_at"),
  origin: text("origin"),
  native: text("native").notNull(),
})

export const sourceReceipts = sqliteTable(
  "import_execution_receipts",
  {
    workspaceId: text("workspace_id").notNull(),
    kind: text("kind").notNull(),
    sourceKey: text("source_key").notNull(),
    importId: text("import_id").notNull(),
    planDigest: text("plan_digest").notNull(),
    sessionId: text("session_id").references(() => sessions.sessionId),
    turnId: text("turn_id"),
    value: text("value").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.kind, table.sourceKey],
    }),
    index("import_receipt_session").on(table.sessionId, table.kind),
  ],
)

export const sourceUpdates = sqliteTable(
  "import_execution_updates",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.sessionId),
    sequence: integer("sequence").notNull(),
    importId: text("import_id").notNull(),
    planDigest: text("plan_digest").notNull(),
    value: text("value").notNull(),
    consumedBy: text("consumed_by"),
  },
  (table) => [primaryKey({ columns: [table.sessionId, table.sequence] })],
)
