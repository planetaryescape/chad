import { sql } from "drizzle-orm"
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core"

export const workspaceState = sqliteTable("workspace_state", {
  id: integer("id").primaryKey(),
  revision: integer("revision").notNull().default(1),
  catalogRevision: integer("catalog_revision").notNull().default(1),
})
export const workspaceWriteGuard = sqliteTable(
  "workspace_write_guard",
  {
    id: integer("id").primaryKey(),
    expectedRevision: integer("expected_revision").notNull(),
    actualRevision: integer("actual_revision").notNull(),
  },
  (table) => [
    check(
      "workspace_revision_guard",
      sql`${table.expectedRevision} = ${table.actualRevision}`,
    ),
  ],
)
const timestamps = {
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}
export const tasks = sqliteTable(
  "workspace_tasks",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    description: text("description").notNull(),
    project: text("project"),
    priority: integer("priority").notNull(),
    status: text("status").notNull(),
    revision: integer("revision").notNull(),
    sources: text("sources").notNull(),
    due: integer("due_at"),
    repeat: text("repeat"),
    authoredBy: text("authored_by").notNull().default("unknown"),
    handoff: text("handoff").notNull().default("none"),
    ...timestamps,
  },
  (table) => [
    index("workspace_tasks_status_id").on(table.status, table.id),
    index("workspace_tasks_project_id").on(table.project, table.id),
  ],
)
export const notes = sqliteTable(
  "workspace_notes",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    project: text("project"),
    state: text("state").notNull(),
    revision: integer("revision").notNull(),
    authoredBy: text("authored_by").notNull().default("unknown"),
    handoff: text("handoff").notNull().default("none"),
    ...timestamps,
  },
  (table) => [
    index("workspace_notes_state_id").on(table.state, table.id),
    index("workspace_notes_project_id").on(table.project, table.id),
  ],
)
export const projects = sqliteTable("workspace_projects", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description").notNull(),
  state: text("state").notNull(),
  ...timestamps,
})
export const tags = sqliteTable(
  "workspace_tags",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [uniqueIndex("workspace_tags_name").on(table.name)],
)
export const memberships = sqliteTable(
  "workspace_memberships",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id),
    entityKind: text("entity_kind").notNull(),
    entityId: text("entity_id").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.projectId, table.entityKind, table.entityId],
    }),
    index("workspace_memberships_entity").on(table.entityKind, table.entityId),
  ],
)
export const tagAssignments = sqliteTable(
  "workspace_tag_assignments",
  {
    tagId: text("tag_id")
      .notNull()
      .references(() => tags.id),
    entityKind: text("entity_kind").notNull(),
    entityId: text("entity_id").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tagId, table.entityKind, table.entityId] }),
    index("workspace_tag_assignments_entity").on(
      table.entityKind,
      table.entityId,
    ),
  ],
)
export const relationships = sqliteTable(
  "workspace_relationships",
  {
    kind: text("kind").notNull(),
    fromKind: text("from_kind").notNull(),
    fromId: text("from_id").notNull(),
    toKind: text("to_kind").notNull(),
    toId: text("to_id").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.kind,
        table.fromKind,
        table.fromId,
        table.toKind,
        table.toId,
      ],
    }),
    index("workspace_relationships_from").on(table.fromKind, table.fromId),
    index("workspace_relationships_to").on(table.toKind, table.toId),
  ],
)
export const legacyMappings = sqliteTable("workspace_legacy_mappings", {
  label: text("label").primaryKey(),
  projectId: text("project_id")
    .notNull()
    .references(() => projects.id),
})
