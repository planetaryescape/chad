import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core"

export const pluginRecords = sqliteTable(
  "persistence_plugin_records",
  {
    workspaceId: text("workspace_id").notNull(),
    scopeKind: text("scope_kind").notNull(),
    scopeOwner: text("scope_owner").notNull(),
    plugin: text("plugin").notNull(),
    key: text("key").notNull(),
    revision: integer("revision").notNull(),
    value: text("value").notNull(),
    provenance: text("provenance").notNull(),
    generation: text("generation"),
  },
  (table) => [
    primaryKey({
      columns: [
        table.workspaceId,
        table.scopeKind,
        table.scopeOwner,
        table.plugin,
        table.key,
      ],
    }),
  ],
)

export const pluginGenerations = sqliteTable(
  "persistence_plugin_generations",
  {
    workspaceId: text("workspace_id").notNull(),
    scopeKind: text("scope_kind").notNull(),
    scopeOwner: text("scope_owner").notNull(),
    plugin: text("plugin").notNull(),
    key: text("key").notNull(),
    generation: text("generation").notNull(),
    expectedRevision: integer("expected_revision").notNull(),
    byteLength: integer("byte_length").notNull(),
    chunkCount: integer("chunk_count").notNull(),
    sha256: text("sha256").notNull(),
    provenance: text("provenance").notNull(),
    committed: integer("committed").notNull().default(0),
  },
  (table) => [
    primaryKey({
      columns: [
        table.workspaceId,
        table.scopeKind,
        table.scopeOwner,
        table.plugin,
        table.key,
        table.generation,
      ],
    }),
    index("persistence_plugin_generation_retention").on(
      table.workspaceId,
      table.scopeKind,
      table.scopeOwner,
      table.plugin,
      table.key,
      table.committed,
      table.expectedRevision,
    ),
  ],
)

export const pluginChunks = sqliteTable(
  "persistence_plugin_chunks",
  {
    workspaceId: text("workspace_id").notNull(),
    scopeKind: text("scope_kind").notNull(),
    scopeOwner: text("scope_owner").notNull(),
    plugin: text("plugin").notNull(),
    key: text("key").notNull(),
    generation: text("generation").notNull(),
    index: integer("chunk_index").notNull(),
    data: text("data").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.workspaceId,
        table.scopeKind,
        table.scopeOwner,
        table.plugin,
        table.key,
        table.generation,
        table.index,
      ],
    }),
  ],
)

export const connectionOwners = sqliteTable(
  "persistence_connection_owners",
  {
    workspaceId: text("workspace_id").notNull(),
    connectionId: text("connection_id").notNull(),
    connectorId: text("connector_id").notNull(),
    ownershipGeneration: integer("ownership_generation").notNull().default(1),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.connectionId] })],
)

export const connectionRecords = sqliteTable(
  "persistence_connection_records",
  {
    workspaceId: text("workspace_id").notNull(),
    connectionId: text("connection_id").notNull(),
    shardId: text("shard_id").notNull(),
    connectorId: text("connector_id").notNull(),
    revision: integer("revision").notNull(),
    resume: text("resume").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.connectionId, table.shardId],
    }),
  ],
)

export const importSources = sqliteTable(
  "persistence_import_sources",
  {
    workspaceId: text("workspace_id").notNull(),
    importId: text("import_id").notNull(),
    source: text("source").notNull(),
    sealed: integer("sealed").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.importId] })],
)

export const archiveRecords = sqliteTable(
  "persistence_archive_records",
  {
    workspaceId: text("workspace_id").notNull(),
    importId: text("import_id").notNull(),
    sourceStore: text("source_store").notNull(),
    sourceKey: text("source_key").notNull(),
    record: text("record").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.workspaceId,
        table.importId,
        table.sourceStore,
        table.sourceKey,
      ],
    }),
  ],
)

export const noticeRecords = sqliteTable(
  "persistence_notices",
  {
    workspaceId: text("workspace_id").notNull(),
    scopeKind: text("scope_kind").notNull(),
    scopeOwner: text("scope_owner").notNull(),
    key: text("key").notNull(),
    connectionId: text("connection_id").notNull(),
    phase: text("phase").notNull(),
    revision: integer("revision").notNull(),
    record: text("record").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.workspaceId,
        table.scopeKind,
        table.scopeOwner,
        table.key,
      ],
    }),
    index("persistence_notices_delivery_page").on(
      table.workspaceId,
      table.scopeKind,
      table.scopeOwner,
      table.connectionId,
      table.phase,
      table.key,
    ),
    index("persistence_notices_connector_page").on(
      table.workspaceId,
      table.connectionId,
      table.phase,
      table.scopeKind,
      table.scopeOwner,
      table.key,
    ),
  ],
)

export const chatOperations = sqliteTable(
  "persistence_chat_operations",
  {
    workspaceId: text("workspace_id").notNull(),
    id: text("id").notNull(),
    connectionId: text("connection_id").notNull(),
    phase: text("phase").notNull(),
    revision: integer("revision").notNull(),
    request: text("request").notNull(),
    reservationId: text("reservation_id"),
    connectorId: text("connector_id"),
    ownershipGeneration: integer("ownership_generation"),
    result: text("result"),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id] }),
    index("persistence_chat_delivery_page").on(
      table.workspaceId,
      table.connectionId,
      table.phase,
      table.id,
    ),
  ],
)
