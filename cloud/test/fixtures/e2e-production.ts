import * as Cloudflare from "@alchemy.run/cloudflare"
import { isDurableObjectExport } from "@alchemy.run/cloudflare/Workers/DurableObject"
import { WorkerBundle } from "@alchemy.run/cloudflare/Workers/Sources/Rolldown"
import * as Cluster from "@alchemy.run/effect-cluster"
import type { Pool } from "@alchemy.run/effect-cluster/Pool"
import * as Alchemy from "alchemy"
import { layerNonInteractive } from "alchemy/Interaction"
import { ArtifactStore, createArtifactStore } from "alchemy/Artifacts"
import { CredentialsStoreLive } from "alchemy/Auth/Credentials"
import { ProfileStoreLive } from "alchemy/Auth/Profile"
import * as Output from "alchemy/Output"
import { noopSession } from "alchemy/Report"
import * as Stack from "alchemy/Stack"
import { PlatformServices } from "alchemy/Util/PlatformServices"
import { Effect, Layer, Option, Redacted, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import { makePool } from "../../src/entities/Infrastructure.ts"

class SynthesisError extends Schema.TaggedError<SynthesisError>()(
  "ProductionPoolSynthesisError",
  { reason: Schema.String },
) {}
const PoolProps = Schema.Struct({ name: Schema.String })
const PoolBindings = Schema.Array(
  Schema.Struct({
    sid: Schema.String,
    data: Schema.Struct({
      entities: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            name: Schema.String,
            module: Schema.String,
            handler: Schema.String,
            program: Schema.optionalKey(Schema.String),
          }),
        ),
      ),
      env: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  }),
)
const Namespace = Schema.Struct({
  type: Schema.Literal("durable_object_namespace"),
  name: Schema.String,
  className: Schema.String,
  storage: Schema.optionalKey(Schema.Literals(["sqlite", "legacy-kv"])),
})
const DatabaseBinding = Schema.Struct({
  type: Schema.Literal("d1"),
  name: Schema.Literal("DB"),
  databaseId: Schema.Unknown,
})
const PrivatePool = Schema.Struct({
  enabled: Schema.Literal(false),
  previewsEnabled: Schema.Literal(false),
})

export const synthesizeProductionPool = (directory: string) =>
  Effect.gen(function* () {
    const compiled = yield* Stack.make({
      name: "ChadCloud",
      providers: Layer.mergeAll(Cloudflare.providers(), Cluster.providers()),
      state: Alchemy.inMemoryState(),
    })(
      Effect.gen(function* () {
        const database = yield* Cloudflare.D1.Database("WorkspaceDatabase", {
          name: "chad-test-workspace",
          migrations: "./migrations",
        })
        return yield* makePool(database)
      }),
    )
    return yield* Effect.gen(function* () {
      const worker = compiled.resources[compiled.output.FQN]
      if (!Cloudflare.isWorker(worker))
        return yield* new SynthesisError({ reason: "MissingWorkerResource" })
      const database = compiled.resources["WorkspaceDatabase"]
      if (!Cloudflare.D1.isDatabase(database))
        return yield* new SynthesisError({
          reason: "MissingSharedDatabaseResource",
        })
      const resource = compiled.resources["ChadCloud"]
      if (resource === undefined || resource.Type !== "Cluster.Pool") {
        return yield* new SynthesisError({ reason: "MissingPoolResource" })
      }
      const news = yield* Schema.decodeUnknownEffect(PoolProps)(resource.Props)
      const bindings = yield* Schema.decodeUnknownEffect(PoolBindings)(
        compiled.bindings[resource.FQN] ?? [],
      )
      const providers = yield* Cluster.Providers
      const provider = providers.get<Pool>("Cluster.Pool")
      if (provider === undefined)
        return yield* new SynthesisError({ reason: "MissingPoolProvider" })
      const attributes = yield* provider.reconcile({
        id: resource.LogicalId,
        fqn: resource.FQN,
        instanceId: "offline-acceptance",
        news,
        olds: undefined,
        output: undefined,
        session: noopSession,
        bindings: bindings.map(({ sid, data }) => ({
          sid,
          data: {
            ...(data.env === undefined ? {} : { env: data.env }),
            ...(data.entities === undefined
              ? {}
              : { entities: [...data.entities] }),
          },
        })),
      })
      const upstream = {
        [resource.FQN]: attributes,
        [database.FQN]: { databaseId: "offline-acceptance-database" },
        ChadCloudGatewayToken: { text: Redacted.make("entities-proof") },
      }
      const policy = yield* Output.evaluate(worker.Props.workersDev, upstream)
      if (!Schema.is(PrivatePool)(policy))
        return yield* new SynthesisError({
          reason: "PublicPoolEndpointEnabled",
        })
      const main = yield* Output.evaluate(worker.Props.main, upstream)
      if (main === undefined)
        return yield* new SynthesisError({ reason: "MissingGeneratedEntry" })
      const exports = worker.Props.exports ?? {}
      const contributions = yield* Schema.decodeUnknownEffect(
        Schema.Array(
          Schema.Struct({
            data: Schema.Struct({
              bindings: Schema.optionalKey(Schema.Array(Schema.Unknown)),
            }),
          }),
        ),
      )(compiled.bindings[worker.FQN] ?? [])
      const namespaces = contributions.flatMap(({ data }) =>
        (data.bindings ?? []).flatMap((binding) => {
          const parsed = Schema.decodeUnknownOption(Namespace)(binding)
          return Option.isSome(parsed) ? [parsed.value] : []
        }),
      )
      const databases = contributions.flatMap(({ data }) =>
        (data.bindings ?? []).flatMap((binding) => {
          const parsed = Schema.decodeUnknownOption(DatabaseBinding)(binding)
          return Option.isSome(parsed) ? [parsed.value] : []
        }),
      )
      const databaseBinding = databases[0]
      if (databases.length !== 1 || databaseBinding === undefined)
        return yield* new SynthesisError({
          reason: "MissingSharedDatabaseBinding",
        })
      if (
        (yield* Output.evaluate(databaseBinding.databaseId, upstream)) !==
        "offline-acceptance-database"
      )
        return yield* new SynthesisError({
          reason: "WrongSharedDatabaseBinding",
        })
      const durableObjects = Object.fromEntries(
        namespaces.map((namespace) => [
          namespace.name,
          {
            className: namespace.className,
            useSQLite: namespace.storage !== "legacy-kv",
          },
        ]),
      )
      const classes = Object.entries(exports)
        .filter(([, value]) => isDurableObjectExport(value))
        .map(([name]) => name)
      if (
        classes.some(
          (name) =>
            !namespaces.some((namespace) => namespace.className === name),
        )
      )
        return yield* new SynthesisError({
          reason: "MissingSynthesizedNamespaceBinding",
        })
      if (Object.keys(durableObjects).length === 0)
        return yield* new SynthesisError({
          reason: "MissingDurableObjectExports",
        })
      const bundle = yield* WorkerBundle
      const output = yield* bundle.build({
        id: worker.LogicalId,
        main,
        compatibility: {
          date: "2026-12-18",
          flags: ["nodejs_compat", "enable_request_signal"],
        },
        entry: { kind: "effect", exports },
        stack: { name: compiled.name, stage: compiled.stage },
        extraOptions: { output: { codeSplitting: false, sourcemap: false } },
      })
      const entry = output.files[0]
      if (entry === undefined)
        return yield* new SynthesisError({ reason: "MissingBundle" })
      const environment = yield* Output.evaluate(
        worker.Props.env ?? {},
        upstream,
      ).pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.Record(Schema.String, Schema.Unknown),
          ),
        ),
      )
      const gateway = environment.CLUSTER_GATEWAY_TOKEN
      if (
        !Redacted.isRedacted(gateway) ||
        typeof Redacted.value(gateway) !== "string"
      )
        return yield* new SynthesisError({ reason: "MissingGatewayToken" })
      const token = yield* Schema.decodeUnknownEffect(Schema.String)(
        Redacted.value(gateway),
      )
      const clusterPool = yield* Schema.decodeUnknownEffect(Schema.String)(
        environment.CLUSTER_POOL,
      )
      const packed = yield* Schema.decodeUnknownEffect(Schema.String)(
        Redacted.isRedacted(environment.CLUSTER_ENV)
          ? Redacted.value(environment.CLUSTER_ENV)
          : environment.CLUSTER_ENV,
      )
      return {
        script:
          typeof entry.content === "string"
            ? entry.content
            : new TextDecoder().decode(entry.content),
        durableObjects,
        bindings: {
          CLUSTER_GATEWAY_TOKEN: token,
          CLUSTER_POOL: clusterPool,
          CLUSTER_ENV: packed,
          ALCHEMY_STACK_NAME: compiled.name,
          ALCHEMY_STAGE: compiled.stage,
        },
        hosted: attributes.entities.map((entity) => entity.handler),
      }
    }).pipe(Effect.provideContext(compiled.services))
  }).pipe(
    Effect.scoped,
    Effect.provideService(Alchemy.Stage, "test"),
    Effect.provideService(Alchemy.AlchemyContext, {
      dotAlchemy: directory,
      dev: false,
      adopt: false,
    }),
    Effect.provide(
      Layer.mergeAll(
        PlatformServices,
        FetchHttpClient.layer,
        layerNonInteractive(),
      ),
    ),
    Effect.provide(
      Layer.mergeAll(
        Alchemy.inMemoryState(),
        CredentialsStoreLive,
        ProfileStoreLive,
      ).pipe(Layer.provide(PlatformServices)),
    ),
    Effect.provideServiceEffect(
      ArtifactStore,
      Effect.sync(createArtifactStore),
    ),
  )
