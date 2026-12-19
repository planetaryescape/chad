import { Effect, Redacted, Schema } from "effect"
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
