import { defineConfig } from "drizzle-kit"

export default defineConfig({
  dialect: "sqlite",
  schema: [
    "./src/workspace/schema.ts",
    "./src/execution/schema.ts",
    "./src/persistence/schema.ts",
    "./src/connections/schema.ts",
    "./src/import/schema.ts",
    "./src/import/execution-schema.ts",
    "./src/connections/commands-schema.ts",
    "./src/cron/schema.ts",
    "./src/auth/schema.ts",
    "./src/sync/schema.ts",
  ],
  out: "./migrations",
})
