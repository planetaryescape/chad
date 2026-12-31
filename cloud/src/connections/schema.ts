import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core"

export const connectionPolicies = sqliteTable(
  "connection_policies",
  {
    workspaceId: text("workspace_id").notNull(),
    connectionId: text("connection_id").notNull(),
    actorIds: text("actor_ids").notNull(),
    targetMachineId: text("target_machine_id"),
    producerMachineIds: text("producer_machine_ids").notNull().default("[]"),
    revision: integer("revision").notNull(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.connectionId] })],
)

export const connectionReceipts = sqliteTable("connection_receipts", {
  requestKey: text("request_key").primaryKey(),
  input: text("input").notNull(),
  receipt: text("receipt").notNull(),
})

export const connectionTransfers = sqliteTable("connection_transfers", {
  operationId: text("operation_id").primaryKey(),
  input: text("input").notNull(),
  receipt: text("receipt").notNull(),
})
