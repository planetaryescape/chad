import {
  CloudflareApiLive,
  CloudflareEnvironment,
} from "@alchemy.run/cloudflare"
import * as d1 from "@distilled.cloud/cloudflare/d1"
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { AuthProvidersLive } from "alchemy/Auth"
import { Console, Effect, FileSystem, Layer, Schema, Stream } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as FetchHttpClient from "effect/http/FetchHttpClient"

const Ledger = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    hash: Schema.String,
  }),
)

const DatabaseSchema = Schema.Array(
  Schema.Struct({
    type: Schema.String,
    name: Schema.String,
    tableName: Schema.String,
    sql: Schema.NullOr(Schema.String),
  }),
)

class SchemaInspectionError extends Schema.TaggedError<SchemaInspectionError>()(
  "SchemaInspectionError",
  {
    reason: Schema.Literals([
      "DatabaseIdentity",
      "MigrationHistory",
      "MigrationHash",
      "ForeignLedger",
    ]),
    migration: Schema.optional(Schema.String),
  },
) {}

const inspect = Effect.fn("inspectWorkspaceSchema")(function* () {
  const fs = yield* FileSystem.FileSystem
  const environment = yield* CloudflareEnvironment
  const { accountId } = yield* environment
  const databases = yield* d1.listDatabases
    .items({ accountId, name: "chad-prod-workspace" })
    .pipe(
      Stream.filter((database) => database.name === "chad-prod-workspace"),
      Stream.runCollect,
    )
  const [match, ...extra] = databases
  if (match?.uuid === undefined || extra.length !== 0) {
    return yield* new SchemaInspectionError({ reason: "DatabaseIdentity" })
  }
  const databaseId = match.uuid
  const database = yield* d1.getDatabase({ accountId, databaseId })
  if (database.name !== "chad-prod-workspace") {
    return yield* new SchemaInspectionError({ reason: "DatabaseIdentity" })
  }

  const ledgerResponse = yield* d1.queryDatabase({
    accountId,
    databaseId,
    sql: "SELECT name, hash FROM __alchemy_migrations ORDER BY id",
  })
  const ledger = yield* Schema.decodeUnknownEffect(Ledger)(
    ledgerResponse.result[0]?.results ?? [],
  )
  const files = (yield* fs.readDirectory("migrations"))
    .filter((file) => file.endsWith(".sql"))
    .sort()
  for (const [index, applied] of ledger.entries()) {
    if (files[index] !== applied.name) {
      return yield* new SchemaInspectionError({
        reason: "MigrationHistory",
        migration: applied.name,
      })
    }
    const sql = yield* fs.readFileString(`migrations/${applied.name}`)
    const hash = new Bun.CryptoHasher("sha256").update(sql).digest("hex")
    if (hash !== applied.hash) {
      return yield* new SchemaInspectionError({
        reason: "MigrationHash",
        migration: applied.name,
      })
    }
  }

  const schemaResponse = yield* d1.queryDatabase({
    accountId,
    databaseId,
    sql: "SELECT type, name, tbl_name AS tableName, sql FROM sqlite_master WHERE name IN ('__alchemy_migrations', '__drizzle_migrations', 'd1_migrations') OR tbl_name LIKE 'client_%' OR name LIKE 'client_%' ORDER BY type, name",
  })
  const schema = yield* Schema.decodeUnknownEffect(DatabaseSchema)(
    schemaResponse.result[0]?.results ?? [],
  )
  if (
    schema.some(
      (entry) =>
        entry.name === "__drizzle_migrations" || entry.name === "d1_migrations",
    )
  ) {
    return yield* new SchemaInspectionError({ reason: "ForeignLedger" })
  }
  yield* Console.log(
    JSON.stringify(
      {
        accountId,
        databaseId,
        databaseName: database.name,
        appliedMigrations: ledger,
        pendingMigrations: files.slice(ledger.length),
        schema,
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

BunRuntime.runMain(inspect().pipe(Effect.provide(CloudflareLive)))
