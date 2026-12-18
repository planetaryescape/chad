import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    include: ["proof/cloud/*.test.ts"],
    pool: "forks",
  },
})
