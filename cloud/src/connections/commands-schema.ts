import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core"

export const commandClaims = sqliteTable(
  "connection_command_claims",
  {
    workspaceId: text("workspace_id").notNull(),
    connectionId: text("connection_id").notNull(),
    eventId: text("event_id").notNull(),
    machineId: text("machine_id").notNull(),
    threadId: text("thread_id").notNull(),
    actorId: text("actor_id").notNull(),
    command: text("command").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.connectionId, table.eventId],
    }),
  ],
)

export const secretContinuations = sqliteTable(
  "connection_secret_continuations",
  {
    workspaceId: text("workspace_id").notNull(),
    connectionId: text("connection_id").notNull(),
    eventId: text("event_id").notNull(),
    machineId: text("machine_id").notNull(),
    threadId: text("thread_id").notNull(),
    actorId: text("actor_id").notNull(),
    identity: text("identity").notNull(),
    sessionId: text("session_id"),
    canonicalThreadId: text("canonical_thread_id").notNull(),
    requestKey: text("request_key"),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.connectionId, table.eventId],
    }),
  ],
)

export const resetClaims = sqliteTable(
  "connection_reset_claims",
  {
    workspaceId: text("workspace_id").notNull(),
    connectionId: text("connection_id").notNull(),
    sessionId: text("session_id").notNull(),
    operationId: text("operation_id").notNull(),
    machineId: text("machine_id").notNull(),
    threadId: text("thread_id").notNull(),
    actorId: text("actor_id").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.workspaceId,
        table.connectionId,
        table.sessionId,
        table.operationId,
      ],
    }),
  ],
)

export const resetPages = sqliteTable(
  "connection_reset_pages",
  {
    workspaceId: text("workspace_id").notNull(),
    connectionId: text("connection_id").notNull(),
    headSessionId: text("head_session_id").notNull(),
    headOperationId: text("head_operation_id").notNull(),
    cursorSessionId: text("cursor_session_id").notNull(),
    canonicalThreadId: text("canonical_thread_id").notNull(),
    machineId: text("machine_id").notNull(),
    operationId: text("operation_id").notNull(),
    claimed: integer("claimed", { mode: "boolean" }).notNull().default(false),
  },
  (table) => [
    primaryKey({
      columns: [
        table.workspaceId,
        table.connectionId,
        table.headSessionId,
        table.headOperationId,
        table.cursorSessionId,
      ],
    }),
    index("connection_reset_pages_head").on(
      table.headSessionId,
      table.headOperationId,
      table.cursorSessionId,
      table.claimed,
    ),
  ],
)
