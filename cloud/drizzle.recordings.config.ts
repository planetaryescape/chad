import { defineConfig } from "drizzle-kit"

export default defineConfig({
  dialect: "sqlite",
  schema: "./src/recordings/schema.ts",
  out: "./recordings-migrations",
})
