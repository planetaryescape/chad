import { sql } from "drizzle-orm"
import { check, integer, sqliteTable, text } from "drizzle-orm/sqlite-core"

export const importGate = sqliteTable(
  "import_gate",
  {
    id: integer("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    importId: text("import_id").notNull(),
    sourceDigest: text("source_digest").notNull(),
    planDigest: text("plan_digest").notNull(),
    phase: text("phase").notNull(),
    revision: integer("revision").notNull(),
    receiptId: text("receipt_id"),
  },
  (table) => [
    check("import_gate_singleton", sql`${table.id} = 1`),
    check(
      "import_gate_phase",
      sql`${table.phase} IN ('Staging', 'Activating', 'CompletePaused', 'Open')`,
    ),
    check("import_gate_revision", sql`${table.revision} > 0`),
    check(
      "import_gate_receipt",
      sql`${table.phase} IN ('Staging', 'Activating') OR ${table.receiptId} IS NOT NULL`,
    ),
  ],
)
