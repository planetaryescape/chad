import {
  CloudflareApiLive,
  CloudflareEnvironment,
} from "@alchemy.run/cloudflare"
import * as d1 from "@distilled.cloud/cloudflare/d1"
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { AuthProvidersLive } from "alchemy/Auth"
import { Console, Effect, Layer } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import {
  assertTargetAccount,
  assertTargetDatabase,
  idleAttemptSql,
  idleRequestSql,
  idleTarget,
  parseIdleReport,
} from "./executor-isolation-idle-core.ts"

export const inspect = Effect.fn("inspectExecutorIdle")(function* () {
  const environment = yield* CloudflareEnvironment
  const { accountId } = yield* environment
  const report = yield* Effect.try({
    try: () => {
      assertTargetAccount(accountId)
      return accountId
    },
    catch: (error) =>
      error instanceof Error ? error : new Error("account_identity"),
  })
  const database = yield* d1.getDatabase({
    accountId: report,
    databaseId: idleTarget.databaseId,
  })
  yield* Effect.try({
    try: () => assertTargetDatabase(database),
    catch: (error) =>
      error instanceof Error ? error : new Error("database_identity"),
  })
  const attempts = yield* d1.queryDatabase({
    accountId: report,
    databaseId: idleTarget.databaseId,
    sql: idleAttemptSql,
  })
  const requests = yield* d1.queryDatabase({
    accountId: report,
    databaseId: idleTarget.databaseId,
    sql: idleRequestSql,
  })
  const parsed = yield* Effect.try({
    try: () => parseIdleReport(attempts, requests),
    catch: (error) =>
      error instanceof Error ? error : new Error("query_malformed"),
  })
  yield* Console.log(
    JSON.stringify(
      {
        databaseName: database.name,
        ...parsed,
      },
      null,
      2,
    ),
  )
})

const CloudflareLive = CloudflareApiLive().pipe(
  Layer.provide(AuthProvidersLive),
  Layer.provide(FetchHttpClient.layer),
  Layer.provideMerge(BunServices.layer),
  Layer.provide(SecureRandom.layerWebCrypto),
)

const invokedDirectly =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith("executor-isolation-idle.ts") ||
    process.argv[1].endsWith("executor-isolation-idle.js"))

if (invokedDirectly) {
  BunRuntime.runMain(inspect().pipe(Effect.provide(CloudflareLive)))
}
