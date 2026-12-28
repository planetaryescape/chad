import {
  CloudflareApiLive,
  CloudflareEnvironment,
} from "@alchemy.run/cloudflare"
import { Retry as CloudflareRetry } from "@distilled.cloud/cloudflare"
import * as access from "@distilled.cloud/cloudflare/zero-trust"
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { AuthProvidersLive } from "alchemy/Auth"
import {
  Clock,
  Config,
  Console,
  Effect,
  Layer,
  Option,
  Redacted,
  Schema,
  Stream,
} from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http"
import * as Browser from "./amp-client-browser.ts"

const ACCOUNT_ID = "69a2bdc41aaa7858308ced04ce5bf17f"
const APP_ID = "fb3d2612-6d8e-44f3-ae56-fab06a8ddf13"
const WORKER_ID = "070ac331a5124be9a7df3330a2ec2880"
const EXISTING_POLICY_ID = "a6237e1c-ed3c-4a7f-acad-0b247a240cea"
const SERVICE_TOKEN_NAME = "Chad Amp cloud personal"
const CLIENT_ID = "amp-cloud-personal"
const CLIENT_NAME = "Amp cloud personal"
const PUBLIC_API = "https://chad-prod-api.guideg6.workers.dev"
const PUBLIC_MCP_URL = `${PUBLIC_API}/mcp`
const SETTINGS_URL = "https://ampcode.com/settings/integrations"
const SERVICE_TOKEN_DURATION = "8760h"
const CLIENT_TTL_MS = 365 * 24 * 60 * 60 * 1000
const MAX_INVENTORY = 1000
const MAX_HTTP_BYTES = 1024 * 1024
const GRANTS = [
  { _tag: "Workspace" },
  { _tag: "Executor", machineIds: ["nix-desktop"] },
  { _tag: "Admin", machineIds: ["nix-desktop"] },
]

const ProvisionStage = Schema.Literals([
  "args",
  "fixed_identity",
  "isolation_gate",
  "browser_config",
  "owner_config",
  "preflight_ui",
  "cloudflare_account",
  "cloudflare_application",
  "cloudflare_policy",
  "cloudflare_token",
  "create_service_token",
  "verify_token",
  "create_policy",
  "verify_policy",
  "list_clients",
  "issue_client",
  "browser_apply",
])
type ProvisionStage = typeof ProvisionStage.Type

const ProvisionReason = Schema.Literals([
  "invalid_args",
  "invalid_fixed_identity",
  "isolation_unverified",
  "missing_browser_tab",
  "invalid_browser_tab",
  "missing_owner_token",
  "preflight_failed",
  "inventory_limit",
  "account_mismatch",
  "application_invalid",
  "existing_policy_missing",
  "existing_policy_changed",
  "policy_invalid",
  "policy_precedence_missing",
  "duplicate_service_token",
  "duplicate_policy",
  "duplicate_client",
  "response_invalid",
  "request_failed",
  "transport_error",
  "http_status",
  "decode_error",
  "body_too_large",
  "timeout",
  "browser_uncertain",
])
type ProvisionReason = typeof ProvisionReason.Type

class ProvisionError extends Schema.TaggedError<ProvisionError>()(
  "ProvisionError",
  {
    stage: ProvisionStage,
    reason: ProvisionReason,
    serviceTokenId: Schema.optionalKey(Schema.String),
    serviceTokenClientId: Schema.optionalKey(Schema.String),
    policyId: Schema.optionalKey(Schema.String),
    clientId: Schema.optionalKey(Schema.String),
    inspectBeforeRetry: Schema.optionalKey(Schema.Boolean),
  },
) {}

interface KnownIds {
  serviceTokenId?: string
  serviceTokenClientId?: string
  policyId?: string
  clientId?: string
}

const failure = (
  stage: ProvisionStage,
  reason: ProvisionReason,
  known: KnownIds,
  inspectBeforeRetry = false,
) =>
  new ProvisionError({
    stage,
    reason,
    ...known,
    ...(inspectBeforeRetry ? { inspectBeforeRetry: true } : {}),
  })

const mapFailure =
  (
    stage: ProvisionStage,
    reason: ProvisionReason,
    known: KnownIds,
    inspectBeforeRetry = false,
  ) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.mapError(() => failure(stage, reason, known, inspectBeforeRetry)),
    )

const FixedIdentity = Schema.Struct({
  accountId: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/)),
  appId: Schema.String.check(Schema.isUUID()),
  workerId: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/)),
  existingPolicyId: Schema.String.check(Schema.isUUID()),
})

const loadBrowserOptions = Effect.fn("Provision.loadBrowserOptions")(function* (
  known: KnownIds,
) {
  const raw = yield* Config.String("CHAD_AMP_BROWSER_TAB").pipe(
    mapFailure("browser_config", "missing_browser_tab", known),
  )
  const tab = yield* Schema.decodeUnknownEffect(Browser.BrowserTab)(raw).pipe(
    Effect.mapError(() =>
      failure("browser_config", "invalid_browser_tab", known),
    ),
  )
  return { tab }
})

const ApplicationSchema = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.String)),
  destinations: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          uri: Schema.optional(Schema.NullOr(Schema.String)),
          workerId: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
    ),
  ),
})

const PolicySchema = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.String)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  decision: Schema.optional(Schema.NullOr(Schema.String)),
  precedence: Schema.optional(Schema.NullOr(Schema.Number)),
  include: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
  exclude: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
  require: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
})

const ServiceTokenRule = Schema.Struct({
  serviceToken: Schema.Struct({ tokenId: Schema.String }),
})

const ServiceTokenSchema = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.String)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  clientId: Schema.optional(Schema.NullOr(Schema.String)),
})

const ClientListSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({ clientId: Schema.String, name: Schema.String }),
  ),
  next: Schema.NullOr(Schema.String),
})

const ClientIssueSchema = Schema.Struct({
  credential: Schema.String,
  metadata: Schema.Struct({
    clientId: Schema.String,
    expiresAt: Schema.Number,
  }),
})

const readBounded = Effect.fnUntraced(function* <E>(
  stream: Stream.Stream<Uint8Array, E>,
) {
  const chunks: Array<Uint8Array> = []
  let size = 0
  let overflow = false
  yield* Stream.runForEach(stream, (chunk) =>
    Effect.sync(() => {
      if (overflow) return
      if (size + chunk.byteLength > MAX_HTTP_BYTES) {
        overflow = true
        return
      }
      chunks.push(chunk)
      size += chunk.byteLength
    }),
  )
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { text: new TextDecoder().decode(bytes), overflow }
})

const publicPost = Effect.fn("Provision.publicPost")(function* (
  path: string,
  body: unknown,
  ownerToken: Redacted.Redacted<string>,
  cfClientId: string,
  cfClientSecret: Redacted.Redacted<string>,
  stage: "list_clients" | "issue_client",
  known: KnownIds,
): Effect.fn.Return<unknown, ProvisionError, HttpClient.HttpClient> {
  const client = yield* HttpClient.HttpClient
  const request = HttpClientRequest.post(`${PUBLIC_API}${path}`).pipe(
    HttpClientRequest.bearerToken(ownerToken),
    HttpClientRequest.setHeader("CF-Access-Client-Id", cfClientId),
    HttpClientRequest.setHeader(
      "CF-Access-Client-Secret",
      Redacted.value(cfClientSecret),
    ),
    HttpClientRequest.setHeader("accept", "application/json"),
    HttpClientRequest.setHeader("content-type", "application/json"),
    HttpClientRequest.bodyJsonUnsafe(body),
  )
  const result = yield* client.execute(request).pipe(
    Effect.flatMap(
      HttpClientResponse.matchStatus({
        "2xx": (response) =>
          readBounded(response.stream).pipe(
            mapFailure(stage, "transport_error", known, true),
            Effect.flatMap((payload) =>
              payload.overflow
                ? Effect.fail(failure(stage, "body_too_large", known, true))
                : Schema.decodeUnknownEffect(
                    Schema.fromJsonString(Schema.Unknown),
                  )(payload.text).pipe(
                    mapFailure(stage, "decode_error", known, true),
                  ),
            ),
          ),
        orElse: () => Effect.fail(failure(stage, "http_status", known, true)),
      }),
    ),
    Effect.mapError((error) =>
      error instanceof ProvisionError
        ? error
        : failure(stage, "transport_error", known, true),
    ),
    Effect.timeoutOption("20 seconds"),
    Effect.provideService(FetchHttpClient.RequestInit, {
      redirect: "manual",
    }),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
  )
  if (Option.isNone(result)) {
    return yield* failure(stage, "timeout", known, true)
  }
  return result.value
})

const policySnapshot = (policy: typeof PolicySchema.Type) =>
  JSON.stringify([
    policy.id ?? null,
    policy.name ?? null,
    policy.decision ?? null,
    policy.precedence ?? null,
    policy.include ?? null,
    policy.exclude ?? null,
    policy.require ?? null,
  ])

const listPolicies = Effect.fn("Provision.listPolicies")(function* (
  accountId: string,
  known: KnownIds,
) {
  return yield* access.listAccessApplicationPoliciesForAccount
    .items({ accountId, appId: APP_ID, perPage: 100 })
    .pipe(
      Stream.take(MAX_INVENTORY + 1),
      Stream.mapEffect((row) => Schema.decodeUnknownEffect(PolicySchema)(row)),
      Stream.runCollect,
      mapFailure("cloudflare_policy", "request_failed", known),
      Effect.flatMap((rows) =>
        rows.length > MAX_INVENTORY
          ? Effect.fail(failure("cloudflare_policy", "inventory_limit", known))
          : Effect.succeed(rows),
      ),
    )
})

const listServiceTokens = Effect.fn("Provision.listServiceTokens")(function* (
  accountId: string,
  known: KnownIds,
) {
  return yield* access.listAccessServiceTokensForAccount
    .items({ accountId, perPage: 100 })
    .pipe(
      Stream.take(MAX_INVENTORY + 1),
      Stream.mapEffect((row) =>
        Schema.decodeUnknownEffect(ServiceTokenSchema)(row),
      ),
      Stream.runCollect,
      mapFailure("cloudflare_token", "request_failed", known),
      Effect.flatMap((rows) =>
        rows.length > MAX_INVENTORY
          ? Effect.fail(failure("cloudflare_token", "inventory_limit", known))
          : Effect.succeed(rows),
      ),
    )
})

const plan = (browserTab: string, preflight: Browser.PreflightMetadata) =>
  Console.log(
    JSON.stringify(
      {
        mode: "plan",
        apply: false,
        fixedIdentity: {
          accountId: ACCOUNT_ID,
          appId: APP_ID,
          workerId: WORKER_ID,
        },
        existingPolicyId: EXISTING_POLICY_ID,
        publicMcpUrl: PUBLIC_MCP_URL,
        settingsUrl: SETTINGS_URL,
        browserTab,
        serviceToken: {
          name: SERVICE_TOKEN_NAME,
          duration: SERVICE_TOKEN_DURATION,
        },
        policy: {
          name: SERVICE_TOKEN_NAME,
          decision: "non_identity",
          include: "only new service token",
          precedence: "after existing policies",
        },
        client: {
          id: CLIENT_ID,
          name: CLIENT_NAME,
          grants: GRANTS,
          expiryDays: 365,
        },
        isolationGate: {
          env: "CHAD_AMP_ISOLATION_VERIFIED",
          requiredValue: "true",
        },
        preflight,
      },
      null,
      2,
    ),
  )

const apply = Effect.gen(function* () {
  const known: KnownIds = {}
  const gate = yield* Config.String("CHAD_AMP_ISOLATION_VERIFIED").pipe(
    mapFailure("isolation_gate", "isolation_unverified", known),
  )
  if (gate !== "true") {
    return yield* failure("isolation_gate", "isolation_unverified", known)
  }
  const browserOptions = yield* loadBrowserOptions(known)
  yield* Browser.preflight(browserOptions).pipe(
    Effect.mapError((error) => failure("preflight_ui", error.reason, known)),
  )
  const environment = yield* CloudflareEnvironment
  const { accountId } = yield* environment
  if (accountId !== ACCOUNT_ID) {
    return yield* failure("cloudflare_account", "account_mismatch", known)
  }
  const application = yield* access
    .getAccessApplicationForAccount({ accountId, appId: APP_ID })
    .pipe(mapFailure("cloudflare_application", "request_failed", known))
  const decodedApplication = yield* Schema.decodeUnknownEffect(
    ApplicationSchema,
  )(application).pipe(
    mapFailure("cloudflare_application", "response_invalid", known),
  )
  const destinations = decodedApplication.destinations ?? []
  if (
    decodedApplication.id !== APP_ID ||
    !destinations.some(
      (destination) =>
        destination.workerId === WORKER_ID ||
        destination.uri?.includes("chad-prod-api.guideg6.workers.dev") === true,
    )
  ) {
    return yield* failure(
      "cloudflare_application",
      "application_invalid",
      known,
    )
  }
  const policies = yield* listPolicies(accountId, known)
  const duplicatePolicy = policies.find(
    (policy) => policy.name === SERVICE_TOKEN_NAME,
  )
  if (duplicatePolicy !== undefined) {
    if (typeof duplicatePolicy.id === "string") {
      known.policyId = duplicatePolicy.id
    }
    return yield* failure("cloudflare_policy", "duplicate_policy", known, true)
  }
  const existingPolicy = policies.find(
    (policy) => policy.id === EXISTING_POLICY_ID,
  )
  if (existingPolicy === undefined) {
    return yield* failure("cloudflare_policy", "existing_policy_missing", known)
  }
  const existingSnapshot = policySnapshot(existingPolicy)
  const existingPrecedence = existingPolicy.precedence
  if (typeof existingPrecedence !== "number") {
    return yield* failure(
      "cloudflare_policy",
      "policy_precedence_missing",
      known,
    )
  }
  const nextPrecedence =
    Math.max(
      existingPrecedence,
      ...policies.map((policy) =>
        typeof policy.precedence === "number" ? policy.precedence : 0,
      ),
    ) + 1
  const tokens = yield* listServiceTokens(accountId, known)
  const duplicateToken = tokens.find(
    (token) => token.name === SERVICE_TOKEN_NAME,
  )
  if (duplicateToken !== undefined) {
    if (typeof duplicateToken.id === "string") {
      known.serviceTokenId = duplicateToken.id
    }
    if (typeof duplicateToken.clientId === "string") {
      known.serviceTokenClientId = duplicateToken.clientId
    }
    return yield* failure(
      "cloudflare_token",
      "duplicate_service_token",
      known,
      true,
    )
  }
  const ownerToken = yield* Config.Redacted("OWNER_API_TOKEN").pipe(
    mapFailure("owner_config", "missing_owner_token", known),
  )
  const createdToken = yield* access
    .createAccessServiceTokenForAccount({
      accountId,
      name: SERVICE_TOKEN_NAME,
      duration: SERVICE_TOKEN_DURATION,
    })
    .pipe(
      CloudflareRetry.none,
      mapFailure("create_service_token", "request_failed", known, true),
    )
  if (typeof createdToken.id === "string") {
    known.serviceTokenId = createdToken.id
  }
  if (typeof createdToken.clientId === "string") {
    known.serviceTokenClientId = createdToken.clientId
  }
  if (
    typeof createdToken.id !== "string" ||
    createdToken.id.length === 0 ||
    typeof createdToken.clientId !== "string" ||
    createdToken.clientId.length === 0 ||
    typeof createdToken.clientSecret !== "string" ||
    createdToken.clientSecret.length === 0
  ) {
    return yield* failure(
      "create_service_token",
      "response_invalid",
      known,
      true,
    )
  }
  const cfClientId = createdToken.clientId
  const cfClientSecret = Redacted.make(createdToken.clientSecret)
  const freshToken = yield* access
    .getAccessServiceTokenForAccount({
      accountId,
      serviceTokenId: createdToken.id,
    })
    .pipe(mapFailure("verify_token", "request_failed", known, true))
  const tokenExpiresAt =
    freshToken.expiresAt ?? createdToken.duration ?? SERVICE_TOKEN_DURATION
  const createdPolicy = yield* access
    .createAccessApplicationPolicyForAccount({
      accountId,
      appId: APP_ID,
      name: SERVICE_TOKEN_NAME,
      decision: "non_identity",
      include: [{ serviceToken: { tokenId: createdToken.id } }],
      precedence: nextPrecedence,
    })
    .pipe(
      CloudflareRetry.none,
      mapFailure("create_policy", "request_failed", known, true),
    )
  if (typeof createdPolicy.id !== "string" || createdPolicy.id.length === 0) {
    return yield* failure("create_policy", "response_invalid", known, true)
  }
  const policyId = createdPolicy.id
  known.policyId = policyId
  const verifiedPolicies = yield* listPolicies(accountId, known)
  const existingAfter = verifiedPolicies.find(
    (policy) => policy.id === EXISTING_POLICY_ID,
  )
  if (
    existingAfter === undefined ||
    policySnapshot(existingAfter) !== existingSnapshot
  ) {
    return yield* failure(
      "verify_policy",
      "existing_policy_changed",
      known,
      true,
    )
  }
  const newPolicy = verifiedPolicies.find((policy) => policy.id === policyId)
  const include = newPolicy?.include
  if (include === undefined || include === null) {
    return yield* failure("verify_policy", "policy_invalid", known, true)
  }
  const decodedInclude = yield* Schema.decodeUnknownEffect(
    Schema.Tuple([ServiceTokenRule]),
    { onExcessProperty: "error" },
  )(include).pipe(mapFailure("verify_policy", "policy_invalid", known, true))
  const [rule] = decodedInclude
  if (
    newPolicy === undefined ||
    newPolicy.name !== SERVICE_TOKEN_NAME ||
    newPolicy.decision !== "non_identity" ||
    newPolicy.precedence !== nextPrecedence ||
    rule.serviceToken.tokenId !== createdToken.id
  ) {
    return yield* failure("verify_policy", "policy_invalid", known, true)
  }
  known.clientId = CLIENT_ID
  let cursor: string | null = null
  let totalClients = 0
  let pages = 0
  while (true) {
    pages += 1
    if (pages > MAX_INVENTORY) {
      return yield* failure("list_clients", "inventory_limit", known, true)
    }
    const listed: unknown = yield* publicPost(
      "/api/clients/list",
      { after: cursor, limit: 100 },
      ownerToken,
      cfClientId,
      cfClientSecret,
      "list_clients",
      known,
    )
    const page: typeof ClientListSchema.Type =
      yield* Schema.decodeUnknownEffect(ClientListSchema)(listed).pipe(
        mapFailure("list_clients", "response_invalid", known, true),
      )
    totalClients += page.items.length
    if (totalClients > MAX_INVENTORY) {
      return yield* failure("list_clients", "inventory_limit", known, true)
    }
    if (
      page.items.some(
        (item) => item.clientId === CLIENT_ID || item.name === CLIENT_NAME,
      )
    ) {
      return yield* failure("list_clients", "duplicate_client", known, true)
    }
    const next: string | null = page.next
    if (next === null) break
    if (next.length === 0) {
      return yield* failure("list_clients", "response_invalid", known, true)
    }
    cursor = next
  }
  const now = yield* Clock.currentTimeMillis
  const issued = yield* publicPost(
    "/api/clients/issue",
    {
      clientId: CLIENT_ID,
      name: CLIENT_NAME,
      grants: GRANTS,
      expiresAt: now + CLIENT_TTL_MS,
    },
    ownerToken,
    cfClientId,
    cfClientSecret,
    "issue_client",
    known,
  )
  const issue = yield* Schema.decodeUnknownEffect(ClientIssueSchema)(
    issued,
  ).pipe(mapFailure("issue_client", "response_invalid", known, true))
  const credential = Redacted.make(issue.credential)
  known.clientId = issue.metadata.clientId
  if (issue.metadata.clientId !== CLIENT_ID) {
    return yield* failure("issue_client", "response_invalid", known, true)
  }
  yield* Browser.apply(
    browserOptions,
    credential,
    cfClientId,
    cfClientSecret,
  ).pipe(
    Effect.mapError((error) =>
      failure("browser_apply", error.reason, known, true),
    ),
  )
  yield* Console.log(
    JSON.stringify({
      ok: true,
      status: "complete",
      accountId: ACCOUNT_ID,
      appId: APP_ID,
      serviceTokenId: createdToken.id,
      serviceTokenClientId: cfClientId,
      serviceTokenExpiresAt: tokenExpiresAt,
      policyId,
      policyPrecedence: nextPrecedence,
      clientId: CLIENT_ID,
      clientExpiresAt: issue.metadata.expiresAt,
    }),
  )
})

const CloudflareLive = CloudflareApiLive().pipe(
  Layer.provide(AuthProvidersLive),
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(BunServices.layer),
  Layer.provide(SecureRandom.layerWebCrypto),
)

const args = process.argv.slice(2)
const invalidArgs = args.some((arg) => arg !== "--apply")
const applyRequested = !invalidArgs && args.includes("--apply")

const program = Effect.gen(function* () {
  yield* Schema.decodeUnknownEffect(FixedIdentity)({
    accountId: ACCOUNT_ID,
    appId: APP_ID,
    workerId: WORKER_ID,
    existingPolicyId: EXISTING_POLICY_ID,
  }).pipe(
    Effect.asVoid,
    mapFailure("fixed_identity", "invalid_fixed_identity", {}),
  )
  if (invalidArgs) {
    return yield* failure("args", "invalid_args", {})
  }
  if (!applyRequested) {
    const browserOptions = yield* loadBrowserOptions({})
    const preflight = yield* Browser.preflight(browserOptions).pipe(
      Effect.mapError((error) => failure("preflight_ui", error.reason, {})),
    )
    yield* plan(browserOptions.tab, preflight)
    return
  }
  return yield* apply.pipe(Effect.provide(CloudflareLive))
})

BunRuntime.runMain(
  program.pipe(
    Effect.provide(BunServices.layer),
    Effect.catchTag("ProvisionError", (error) =>
      Console.error(
        JSON.stringify({
          ok: false,
          stage: error.stage,
          reason: error.reason,
          serviceTokenId: error.serviceTokenId,
          policyId: error.policyId,
          clientId: error.clientId,
          inspectBeforeRetry: error.inspectBeforeRetry === true,
        }),
      ).pipe(Effect.andThen(Effect.fail(error))),
    ),
  ),
)
