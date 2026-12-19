import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core"

export const cronJobs = sqliteTable(
  "cron_jobs",
  {
    workspaceId: text("workspace_id").notNull(),
    name: text("name").notNull(),
    jobId: text("job_id"),
    targetMachineId: text("target_machine_id").notNull(),
    timezone: text("timezone").notNull(),
    revision: integer("revision").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull(),
    job: text("job").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.name] }),
    index("cron_jobs_target_page").on(
      table.workspaceId,
      table.targetMachineId,
      table.name,
    ),
  ],
)
