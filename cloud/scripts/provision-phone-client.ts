// Signs the owner's iPhone in to workspace sync.
//
// The phone needs two credentials to reach /api/sync: a Cloudflare Access
// service token for the Access application in front of the public Worker, and
// a Workspace client key for the Worker itself. This script makes or rotates
// both, then shows them once as a QR code holding
// `chad://workspace-sync#<base64url JSON>`. Scanning it with the iPhone Camera
// opens Chad, which asks before saving them to the Keychain. Nothing else
// prints a secret.
//
// Run from cloud/ on the machine with the Alchemy profile and cloud/.env:
//   nix develop .. -c bun scripts/provision-phone-client.ts          # plan
//   nix develop .. -c bun scripts/provision-phone-client.ts --apply  # do it
// Running --apply again rotates both secrets and shows a new code; the old
// ones stop working.

import {
  CloudflareApiLive,
  CloudflareEnvironment,
} from "@alchemy.run/cloudflare"
import { Retry as CloudflareRetry } from "@distilled.cloud/cloudflare"
import * as access from "@distilled.cloud/cloudflare/zero-trust"
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { AuthProvidersLive } from "alchemy/Auth"
import { spawnSync } from "node:child_process"
import {
  Config,
  Console,
  Effect,
  Layer,
  Redacted,
  Schedule,
  Schema,
  Stream,
} from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { FetchHttpClient } from "effect/http"

const ACCOUNT_ID = "69a2bdc41aaa7858308ced04ce5bf17f"
const APP_ID = "fb3d2612-6d8e-44f3-ae56-fab06a8ddf13"
const PUBLIC_API = "https://chad-prod-api.guideg6.workers.dev"
const NAME = "Chad iPhone"
const CLIENT_ID = "iphone"
const SERVICE_TOKEN_DURATION = "8760h"
const CLIENT_TTL_MS = 365 * 24 * 60 * 60 * 1000

export class PhoneProvisionError extends Schema.TaggedError<PhoneProvisionError>()(
  "PhoneProvisionError",
  { step: Schema.String, detail: Schema.String },
) {}

const fail = (step: string, detail: string) =>
  Effect.fail(new PhoneProvisionError({ step, detail }))

const Policy = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  decision: Schema.optional(Schema.NullOr(Schema.String)),
  precedence: Schema.optional(Schema.NullOr(Schema.Number)),
  include: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
  exclude: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
  require: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
})
type Policy = typeof Policy.Type

const Token = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  clientId: Schema.optional(Schema.NullOr(Schema.String)),
})

const Client = Schema.Struct({
  clientId: Schema.String,
  revoked: Schema.Boolean,
  revision: Schema.Number,
})
const ClientPage = Schema.Struct({
  items: Schema.Array(Client),
  next: Schema.NullOr(Schema.String),
})
const Issued = Schema.Struct({
  credential: Schema.String,
  metadata: Schema.Struct({
    clientId: Schema.String,
    expiresAt: Schema.Number,
  }),
})

const snapshot = (policies: ReadonlyArray<Policy>) =>
  JSON.stringify(
    policies
      .filter((policy) => policy.name !== NAME)
      .map((policy) => [
        policy.id,
        policy.name ?? null,
        policy.decision ?? null,
        policy.precedence ?? null,
        policy.include ?? null,
        policy.exclude ?? null,
        policy.require ?? null,
      ])
      .sort(),
  )

const includesOnly = (policy: Policy, tokenId: string) =>
  policy.decision === "non_identity" &&
  (policy.exclude ?? []).length === 0 &&
  (policy.require ?? []).length === 0 &&
  JSON.stringify(policy.include ?? []) ===
    JSON.stringify([{ serviceToken: { tokenId } }])

const inventory = Effect.fn("PhoneProvision.inventory")(function* () {
  const { accountId } = yield* yield* CloudflareEnvironment
  if (accountId !== ACCOUNT_ID)
    return yield* fail("account", "The Cloudflare profile is another account.")
  const application = yield* access.getAccessApplicationForAccount({
    accountId,
    appId: APP_ID,
  })
  if (application.id !== APP_ID)
    return yield* fail("application", "The Access application is missing.")
  const policies = yield* access.listAccessApplicationPoliciesForAccount
    .items({ accountId, appId: APP_ID, perPage: 100 })
    .pipe(
      Stream.take(1001),
      Stream.mapEffect((row) => Schema.decodeUnknownEffect(Policy)(row)),
      Stream.runCollect,
    )
  const tokens = yield* access.listAccessServiceTokensForAccount
    .items({ accountId, perPage: 100 })
    .pipe(
      Stream.take(1001),
      Stream.mapEffect((row) => Schema.decodeUnknownEffect(Token)(row)),
      Stream.runCollect,
    )
  if (policies.length > 1000 || tokens.length > 1000)
    return yield* fail("inventory", "Too many Access policies or tokens.")
  const token = tokens.filter((row) => row.name === NAME)
  const policy = policies.filter((row) => row.name === NAME)
  if (token.length > 1 || policy.length > 1)
    return yield* fail("inventory", `More than one "${NAME}" token or policy.`)
  if ((token[0] === undefined) !== (policy[0] === undefined))
    return yield* fail(
      "inventory",
      `Only one of the "${NAME}" token and policy exists; remove it in the Cloudflare dashboard and run again.`,
    )
  if (
    token[0] !== undefined &&
    policy[0] !== undefined &&
    !includesOnly(policy[0], token[0].id)
  )
    return yield* fail(
      "inventory",
      `The "${NAME}" policy does not admit exactly its token.`,
    )
  return {
    accountId,
    policies,
    existing:
      token[0] === undefined || policy[0] === undefined
        ? undefined
        : { token: token[0], policy: policy[0] },
  }
})

/** The Access service token for the phone, created or with a new secret. */
const accessToken = Effect.fn("PhoneProvision.accessToken")(function* (
  found: Effect.Success<ReturnType<typeof inventory>>,
) {
  const { accountId, policies, existing } = found
  if (existing !== undefined) {
    const rotated = yield* access
      .rotateAccessServiceToken({
        accountId,
        serviceTokenId: existing.token.id,
      })
      .pipe(CloudflareRetry.none)
    if (
      rotated.id !== existing.token.id ||
      typeof rotated.clientId !== "string" ||
      typeof rotated.clientSecret !== "string"
    )
      return yield* fail("rotate_token", "Unexpected rotation response.")
    return {
      clientId: rotated.clientId,
      secret: Redacted.make(rotated.clientSecret),
    }
  }
  const created = yield* access
    .createAccessServiceTokenForAccount({
      accountId,
      name: NAME,
      duration: SERVICE_TOKEN_DURATION,
    })
    .pipe(CloudflareRetry.none)
  if (
    typeof created.id !== "string" ||
    typeof created.clientId !== "string" ||
    typeof created.clientSecret !== "string"
  )
    return yield* fail("create_token", "Unexpected token response.")
  const precedence =
    Math.max(0, ...policies.map((policy) => policy.precedence ?? 0)) + 1
  yield* access
    .createAccessApplicationPolicyForAccount({
      accountId,
      appId: APP_ID,
      name: NAME,
      decision: "non_identity",
      include: [{ serviceToken: { tokenId: created.id } }],
      precedence,
    })
    .pipe(CloudflareRetry.none)
  return {
    clientId: created.clientId,
    secret: Redacted.make(created.clientSecret),
  }
})

const post = Effect.fn("PhoneProvision.post")(function* (
  path: string,
  body: unknown,
  owner: Redacted.Redacted<string>,
  edge: {
    readonly clientId: string
    readonly secret: Redacted.Redacted<string>
  },
) {
  const response = yield* Effect.tryPromise({
    try: () =>
      fetch(`${PUBLIC_API}${path}`, {
        method: "POST",
        redirect: "manual",
        headers: {
          authorization: `Bearer ${Redacted.value(owner)}`,
          "cf-access-client-id": edge.clientId,
          "cf-access-client-secret": Redacted.value(edge.secret),
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      }),
    catch: () => new PhoneProvisionError({ step: path, detail: "transport" }),
  })
  if (!response.ok) return yield* fail(path, `HTTP ${response.status}`)
  return yield* Effect.tryPromise({
    try: () => response.json() as Promise<unknown>,
    catch: () => new PhoneProvisionError({ step: path, detail: "decode" }),
  })
})

/** The Workspace client key for the phone, issued or rotated. */
const workspaceKey = Effect.fn("PhoneProvision.workspaceKey")(function* (
  owner: Redacted.Redacted<string>,
  edge: {
    readonly clientId: string
    readonly secret: Redacted.Redacted<string>
  },
) {
  // A new Access token can take a few seconds to reach the edge.
  const listed = yield* post(
    "/api/clients/list",
    { after: null, limit: 100 },
    owner,
    edge,
  ).pipe(
    Effect.retry({
      times: 10,
      schedule: Schedule.spaced("3 seconds"),
    }),
  )
  let page = yield* Schema.decodeUnknownEffect(ClientPage)(listed)
  let client = page.items.find((row) => row.clientId === CLIENT_ID)
  while (client === undefined && page.next !== null) {
    page = yield* Schema.decodeUnknownEffect(ClientPage)(
      yield* post(
        "/api/clients/list",
        { after: page.next, limit: 100 },
        owner,
        edge,
      ),
    )
    client = page.items.find((row) => row.clientId === CLIENT_ID)
  }
  if (client?.revoked === true)
    return yield* fail(
      "client",
      `Client "${CLIENT_ID}" is revoked and cannot be reissued.`,
    )
  const issued =
    client === undefined
      ? yield* post(
          "/api/clients/issue",
          {
            clientId: CLIENT_ID,
            name: NAME,
            grants: [{ _tag: "Workspace" }],
            expiresAt: Date.now() + CLIENT_TTL_MS,
          },
          owner,
          edge,
        )
      : yield* post(
          "/api/clients/rotate",
          { clientId: CLIENT_ID, expectedRevision: client.revision },
          owner,
          edge,
        )
  const decoded = yield* Schema.decodeUnknownEffect(Issued)(issued)
  if (decoded.metadata.clientId !== CLIENT_ID)
    return yield* fail("client", "Unexpected client response.")
  return Redacted.make(decoded.credential)
})

const showCode = Effect.fn("PhoneProvision.showCode")(function* (
  link: Redacted.Redacted<string>,
) {
  const qr = spawnSync("qrencode", ["-t", "ANSIUTF8", "-m", "2"], {
    input: Redacted.value(link),
    stdio: ["pipe", "inherit", "inherit"],
  })
  if (qr.status !== 0)
    return yield* fail("qr", "qrencode failed; nothing was shown.")
  yield* Console.log(
    "\nScan this with the iPhone Camera and tap Connect in Chad. Then clear the terminal (it holds the code).",
  )
})

export const encodeLink = (fields: {
  readonly url: string
  readonly clientId: string
  readonly token: string
  readonly accessClientId: string
  readonly accessClientSecret: string
}) =>
  `chad://workspace-sync#${Buffer.from(JSON.stringify(fields)).toString("base64url")}`

const main = Effect.gen(function* () {
  const apply = process.argv.includes("--apply")
  const found = yield* inventory()
  const before = snapshot(found.policies)
  yield* Console.log(
    JSON.stringify({
      apply,
      accessToken: found.existing === undefined ? "create" : "rotate",
      policy:
        found.existing === undefined
          ? `create "${NAME}", service token only`
          : `keep ${found.existing.policy.id}`,
      client: `${CLIENT_ID}, Workspace grant, issue or rotate`,
      otherPolicies: found.policies.length - (found.existing ? 1 : 0),
    }),
  )
  if (!apply) return
  const owner = yield* Config.Redacted("OWNER_API_TOKEN")
  const edge = yield* accessToken(found)
  const after = yield* inventory()
  if (snapshot(after.policies) !== before)
    return yield* fail("verify", "Another Access policy changed; stopping.")
  const token = yield* workspaceKey(owner, edge)
  yield* showCode(
    Redacted.make(
      encodeLink({
        url: PUBLIC_API,
        clientId: CLIENT_ID,
        token: Redacted.value(token),
        accessClientId: edge.clientId,
        accessClientSecret: Redacted.value(edge.secret),
      }),
    ),
  )
})

if (import.meta.main) {
  const CloudflareLive = CloudflareApiLive().pipe(
    Layer.provide(AuthProvidersLive),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(BunServices.layer),
    Layer.provide(SecureRandom.layerWebCrypto),
  )
  BunRuntime.runMain(
    main.pipe(
      Effect.provide(CloudflareLive),
      Effect.provide(BunServices.layer),
      Effect.tapError((error) =>
        Console.error(
          error instanceof PhoneProvisionError
            ? `${error.step}: ${error.detail}`
            : "Cloudflare request failed",
        ),
      ),
    ),
  )
}
