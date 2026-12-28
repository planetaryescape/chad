import {
  CloudflareApiLive,
  CloudflareEnvironment,
} from "@alchemy.run/cloudflare"
import * as access from "@distilled.cloud/cloudflare/zero-trust"
import * as workers from "@distilled.cloud/cloudflare/workers"
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { AuthProvidersLive } from "alchemy/Auth"
import { Console, Effect, Layer, Schema, Stream } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as FetchHttpClient from "effect/http/FetchHttpClient"

const Application = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.String)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  domain: Schema.optional(Schema.NullOr(Schema.String)),
  type: Schema.optional(Schema.NullOr(Schema.String)),
  aud: Schema.optional(Schema.NullOr(Schema.String)),
  destinations: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          type: Schema.optional(Schema.NullOr(Schema.String)),
          uri: Schema.optional(Schema.NullOr(Schema.String)),
          workerId: Schema.optional(Schema.NullOr(Schema.String)),
          overrides: Schema.optional(
            Schema.NullOr(
              Schema.Array(
                Schema.Struct({
                  behavior: Schema.String,
                  pathPattern: Schema.String,
                }),
              ),
            ),
          ),
        }),
      ),
    ),
  ),
})

const Policy = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.String)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  decision: Schema.optional(Schema.NullOr(Schema.String)),
  include: Schema.optional(
    Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
  ),
  exclude: Schema.optional(
    Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
  ),
  require: Schema.optional(
    Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
  ),
})

class AccessInspectionError extends Schema.TaggedError<AccessInspectionError>()(
  "AccessInspectionError",
  {
    reason: Schema.Literal("inventory_limit"),
  },
) {}

const inspect = Effect.fn("inspectChadAccess")(function* () {
  const environment = yield* CloudflareEnvironment
  const { accountId } = yield* environment
  const inventory = yield* access.listAccessApplicationsForAccount
    .items({ accountId, perPage: 100 })
    .pipe(
      Stream.take(1001),
      Stream.mapEffect(Schema.decodeUnknownEffect(Application)),
      Stream.runCollect,
    )
  if (inventory.length > 1000) {
    return yield* new AccessInspectionError({ reason: "inventory_limit" })
  }
  const applications = inventory.filter(
    (application) =>
      application.domain?.includes("chad-prod-api.guideg6.workers.dev") ===
        true || application.name?.toLowerCase().includes("chad") === true,
  )
  const results = []
  for (const application of applications) {
    if (!application.id) continue
    const policies = yield* access.listAccessApplicationPoliciesForAccount
      .items({ accountId, appId: application.id, perPage: 100 })
      .pipe(
        Stream.take(1001),
        Stream.mapEffect(Schema.decodeUnknownEffect(Policy)),
        Stream.map((policy) => ({
          id: policy.id,
          name: policy.name,
          decision: policy.decision,
          includeKinds: policy.include?.flatMap(Object.keys) ?? [],
          excludeKinds: policy.exclude?.flatMap(Object.keys) ?? [],
          requireKinds: policy.require?.flatMap(Object.keys) ?? [],
        })),
        Stream.runCollect,
      )
    if (policies.length > 1000) {
      return yield* new AccessInspectionError({ reason: "inventory_limit" })
    }
    results.push({ ...application, policies })
  }
  const settings = yield* workers.getScriptScriptAndVersionSetting({
    accountId,
    scriptName: "chad-prod-api",
  })
  const publicWorkerBindings = settings.bindings?.map((binding) => ({
    name: binding.name,
    type: binding.type,
  }))
  yield* Console.log(
    JSON.stringify(
      { accountId, applications: results, publicWorkerBindings },
      null,
      2,
    ),
  )
})

const CloudflareLive = CloudflareApiLive().pipe(
  Layer.provide(AuthProvidersLive),
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(BunServices.layer),
  Layer.provide(SecureRandom.layerWebCrypto),
)

BunRuntime.runMain(inspect().pipe(Effect.provide(CloudflareLive)))
