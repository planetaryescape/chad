import { join } from "node:path"
import { Effect, FileSystem, Redacted, Schema } from "effect"
import { CloudError, Id } from "./Protocol.ts"

const Settings = Schema.Struct({
  url: Schema.URLFromString,
  machineId: Id,
  token: Schema.String.check(Schema.isMinLength(1)),
})

export interface Config {
  readonly url: string
  readonly machineId: string
  readonly token: Redacted.Redacted<string>
}

export const read = Effect.fn("CloudExecutor.Config.read")(function* (
  variables: Readonly<Record<string, string | undefined>>,
) {
  const url = variables["CHAD_CLOUD_URL"]
  const machineId = variables["CHAD_CLOUD_MACHINE_ID"]
  const token = variables["CHAD_CLOUD_MACHINE_TOKEN"]
  if (url === undefined && machineId === undefined && token === undefined) {
    return undefined
  }
  const parsed = yield* Schema.decodeUnknownEffect(Settings)({
    url,
    machineId,
    token,
  }).pipe(
    Effect.mapError(
      () => new CloudError({ operation: "config", reason: "InvalidInput" }),
    ),
  )
  const address = parsed.url
  if (
    address.username !== "" ||
    address.password !== "" ||
    address.search !== "" ||
    address.hash !== "" ||
    (address.protocol !== "https:" &&
      !(
        address.protocol === "http:" &&
        ["127.0.0.1", "[::1]", "localhost"].includes(address.hostname)
      ))
  ) {
    return yield* new CloudError({
      operation: "config",
      reason: "InvalidInput",
    })
  }
  return {
    url: address.toString().replace(/\/$/, ""),
    machineId: parsed.machineId,
    token: Redacted.make(parsed.token),
  } satisfies Config
})

/** Explicit environment configuration wins; a damaged enrollment never falls back to local mode. */
export const load = Effect.fn("CloudExecutor.Config.load")(function* (
  variables: Readonly<Record<string, string | undefined>>,
  data: string,
) {
  const configured = yield* read(variables)
  if (configured !== undefined) return configured
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs
    .readFileString(join(data, "state", "worker.json"))
    .pipe(
      Effect.catchTag("PlatformError", (error) =>
        error.reason._tag === "NotFound"
          ? Effect.undefined
          : Effect.fail(error),
      ),
      Effect.mapError(
        () => new CloudError({ operation: "config", reason: "RecoveryState" }),
      ),
    )
  if (text === undefined) {
    const refused = yield* Effect.all([
      fs.exists(join(data, "state", "worker-pair.json")),
      fs.exists(join(data, "state", "connector.json")),
    ]).pipe(
      Effect.mapError(
        () => new CloudError({ operation: "config", reason: "RecoveryState" }),
      ),
    )
    if (refused.some(Boolean))
      return yield* new CloudError({
        operation: "config",
        reason: "RecoveryState",
      })
    return undefined
  }
  const saved = yield* Schema.decodeEffect(
    Schema.fromJsonString(
      Schema.Struct({
        url: Schema.String,
        machineId: Id,
        token: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
      }),
    ),
  )(text).pipe(
    Effect.mapError(
      () => new CloudError({ operation: "config", reason: "RecoveryState" }),
    ),
  )
  return yield* read({
    CHAD_CLOUD_URL: saved.url,
    CHAD_CLOUD_MACHINE_ID: saved.machineId,
    CHAD_CLOUD_MACHINE_TOKEN: saved.token,
  })
})
