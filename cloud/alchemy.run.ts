import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Cluster from "@alchemy.run/effect-cluster"
import * as Alchemy from "alchemy"
import { Build } from "alchemy/Command"
import type { StackServices } from "alchemy/Stack"
import { Config, Effect, Layer, Redacted, Schema } from "effect"
import { gatewayToken, makePool } from "./src/entities/Infrastructure.ts"
import { Origin } from "./src/auth/Configuration.ts"

const Access = Schema.Union([
  Schema.Struct({
    CF_ACCESS_ISSUER: Schema.Literal(""),
    CF_ACCESS_AUDIENCE: Schema.Literal(""),
    CF_ACCESS_OWNER_SUBJECT: Schema.Literal(""),
  }),
  Schema.Struct({
    CF_ACCESS_ISSUER: Origin,
    CF_ACCESS_AUDIENCE: Schema.NonEmptyString,
    CF_ACCESS_OWNER_SUBJECT: Schema.NonEmptyString,
  }),
])
const parseConfig = <A>(schema: Schema.ConstraintDecoder<A>, input: unknown) =>
  Schema.decodeUnknownEffect(schema)(input).pipe(
    Effect.mapError((cause) => new Config.ConfigError(cause)),
  )
const stageName = Effect.flatMap(Alchemy.Stage, (stage) =>
  parseConfig(
    Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/)),
    stage,
  ),
)

export const makeStack = <
  Requirements extends StackServices | Cloudflare.Providers | Cluster.Providers,
>(
  makePool: (
    database: Cloudflare.D1.Database,
  ) => Effect.Effect<Cloudflare.Worker, Config.ConfigError, Requirements>,
) =>
  Alchemy.Stack(
    "ChadCloud",
    {
      providers: Layer.mergeAll(Cloudflare.providers(), Cluster.providers()),
      state: Alchemy.localState(),
    },
    Effect.gen(function* () {
      const stage = yield* stageName
      const migrations = yield* Build("DatabaseMigrations", {
        command: "bun scripts/prepare-migrations.ts migrations dist/migrations",
        cwd: ".",
        outdir: "dist/migrations",
        memo: {
          include: [
            "migrations/**/*.sql",
            "migrations/meta/_journal.json",
            "scripts/prepare-migrations.ts",
          ],
          lockfile: true,
        },
      })
      const database = yield* Cloudflare.D1.Database("WorkspaceDatabase", {
        name: `chad-${stage}-workspace`,
        migrations: migrations.outdir,
      })
      const pool = yield* makePool(database)
      const recordings = yield* RecordingWorker()
      const api = yield* PublicWorker(database, pool, recordings)
      return {
        apiUrl: api.url,
        apiWorkerName: api.workerName,
        databaseName: database.databaseName,
        poolWorkerName: pool.workerName,
        recordingsUrl: recordings.url,
        recordingsWorkerName: recordings.workerName,
      }
    }),
  )

export const PublicWorker = (
  database: Cloudflare.D1.Database,
  pool: Cloudflare.Worker,
  recordings?: Cloudflare.Worker,
) =>
  Effect.gen(function* () {
    const stage = yield* stageName
    const ownerApiToken = yield* Config.Redacted("OWNER_API_TOKEN")
    yield* parseConfig(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(32)),
      Redacted.value(ownerApiToken).length,
    )
    const dashboardOrigin = yield* Config.schema(Origin, "DASHBOARD_ORIGIN")
    const poolToken = yield* gatewayToken
    const githubToken = yield* Config.Redacted(
      "GITHUB_PULL_REQUESTS_TOKEN",
    ).pipe(Config.withDefault(Redacted.make("")))
    const access = yield* parseConfig(Access, {
      CF_ACCESS_ISSUER: yield* Config.String("CF_ACCESS_ISSUER").pipe(
        Config.withDefault(""),
      ),
      CF_ACCESS_AUDIENCE: yield* Config.String("CF_ACCESS_AUDIENCE").pipe(
        Config.withDefault(""),
      ),
      CF_ACCESS_OWNER_SUBJECT: yield* Config.String(
        "CF_ACCESS_OWNER_SUBJECT",
      ).pipe(Config.withDefault("")),
    })
    const dashboard = yield* Build("DashboardBuild", {
      command: "bun run build",
      cwd: "../ui",
      outdir: "dist",
      memo: {
        include: ["**/*", "../bun.lock", "../package.json"],
        lockfile: true,
      },
    })
    const chatMedia = yield* Cloudflare.R2.Bucket("ChatAttachments", {
      name: `chad-${stage}-chat-attachments`,
      publicAccess: false,
      domains: [],
      locationHint: "weur",
    })
    return yield* Cloudflare.Worker("PublicApi", {
      name: `chad-${stage}-api`,
      main: "./src/worker.ts",
      placement: { region: "aws:eu-west-1" },
      assets: {
        directory: dashboard.outdir,
        runWorkerFirst: true,
        htmlHandling: "none",
        notFoundHandling: "none",
        headers: [
          "/*",
          "  Cache-Control: private, no-store",
          "  X-Content-Type-Options: nosniff",
          "  Referrer-Policy: no-referrer",
          "  Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
        ].join("\n"),
      },
      compatibility: {
        date: "2026-12-18",
        flags: ["nodejs_compat", "enable_request_signal"],
      },
      workersDev: { enabled: true, previewsEnabled: false },
      observability: {
        enabled: true,
        redactQueryString: true,
        logs: {
          enabled: true,
          invocationLogs: true,
          persist: true,
          headSamplingRate: 1,
        },
        traces: { enabled: true, persist: true, headSamplingRate: 1 },
      },
      env: {
        DB: database,
        CHAT_MEDIA_BUCKET: chatMedia,
        CLUSTER_POOL: pool,
        CLUSTER_GATEWAY_TOKEN: poolToken,
        OWNER_API_TOKEN: ownerApiToken,
        GITHUB_PULL_REQUESTS_TOKEN: githubToken,
        DASHBOARD_ORIGIN: dashboardOrigin,
        ...access,
        ...(recordings === undefined ? {} : { RECORDINGS_SERVICE: recordings }),
      },
    })
  })

export const RecordingWorker = () =>
  Effect.gen(function* () {
    const stage = yield* stageName
    const migrations = yield* Build("RecordingMigrations", {
      command:
        "bun scripts/prepare-migrations.ts recordings-migrations dist/recordings-migrations",
      cwd: ".",
      outdir: "dist/recordings-migrations",
      memo: {
        include: [
          "recordings-migrations/**/*.sql",
          "recordings-migrations/meta/_journal.json",
          "scripts/prepare-migrations.ts",
        ],
        lockfile: true,
      },
    })
    const database = yield* Cloudflare.D1.Database("RecordingDatabase", {
      name: `chad-${stage}-recordings`,
      migrations: migrations.outdir,
    })
    const bucket = yield* Cloudflare.R2.Bucket("RecordingOriginals", {
      name: `chad-${stage}-recording-originals`,
      publicAccess: false,
      domains: [],
      locationHint: "weur",
    })
    const ownerToken = yield* Config.Redacted("OWNER_API_TOKEN")
    return yield* Cloudflare.Worker("RecordingApi", {
      name: `chad-${stage}-recordings`,
      main: "./src/recordings/worker.ts",
      compatibility: {
        date: "2026-12-18",
        flags: ["nodejs_compat", "enable_request_signal"],
      },
      workersDev: { enabled: true, previewsEnabled: false },
      observability: {
        enabled: true,
        redactQueryString: true,
        logs: {
          enabled: true,
          invocationLogs: false,
          persist: true,
          headSamplingRate: 0.1,
        },
        traces: { enabled: true, persist: true, headSamplingRate: 0.1 },
      },
      env: { DB: database, BUCKET: bucket, OWNER_API_TOKEN: ownerToken },
    })
  })

export type WorkerEnv = Cloudflare.InferEnv<ReturnType<typeof PublicWorker>>

export default makeStack(makePool)
