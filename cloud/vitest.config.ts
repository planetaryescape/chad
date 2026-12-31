import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin"
import { defineConfig } from "vitest/config"
import { Effect } from "effect"
import { buildEntitiesProof } from "./test/fixtures/entities-build.ts"

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [
          cloudflareTest({
            main: await Effect.runPromise(buildEntitiesProof),
            remoteBindings: false,
            miniflare: {
              compatibilityDate: "2026-12-18",
              compatibilityFlags: ["nodejs_compat"],
              d1Databases: ["DB", "RECORDINGS_DB"],
              r2Buckets: ["RECORDING_BUCKET", "CHAT_MEDIA_BUCKET"],
              durableObjects: {
                ClusterEntity: { className: "ClusterEntity", useSQLite: true },
                ClusterScheduled: {
                  className: "ClusterScheduled",
                  useSQLite: true,
                },
                ClusterWorkflow: {
                  className: "ClusterWorkflow",
                  useSQLite: true,
                },
              },
              bindings: {
                TEST_MIGRATIONS: await readD1Migrations("./migrations"),
                TEST_RECORDING_MIGRATIONS: await readD1Migrations(
                  "./recordings-migrations",
                ),
                OWNER_API_TOKEN: "test-owner-token-not-a-real-credential",
                DASHBOARD_ORIGIN: "https://chad.example",
                CLUSTER_GATEWAY_TOKEN: "entities-proof",
                ALCHEMY_STACK_NAME: "chad-entities-proof",
                ALCHEMY_STAGE: "test",
              },
            },
          }),
        ],
        test: {
          name: "workers",
          include: ["test/**/*.test.ts"],
          exclude: [
            "test/import-export.test.ts",
            "test/e2e-executor.test.ts",
            "test/migrations-build.test.ts",
            "test/client-release-plan.test.ts",
            "test/executor-isolation-gate-runtime.test.ts",
            "test/provision-amp-client.test.ts",
          ],
          setupFiles: ["./test/setup.ts"],
        },
      },
      {
        test: {
          name: "node",
          environment: "node",
          include: [
            "test/import-export.test.ts",
            "test/e2e-executor.test.ts",
            "test/migrations-build.test.ts",
            "test/client-release-plan.test.ts",
            "test/executor-isolation-gate-runtime.test.ts",
            "test/provision-amp-client.test.ts",
          ],
        },
      },
    ],
  },
})
