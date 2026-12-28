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
  Duration,
  Effect,
  Layer,
  Option,
  Redacted,
  Schedule,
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
const LIST_CLIENTS_BUDGET_MS = 60_000
const LIST_CLIENTS_ATTEMPT_TIMEOUT_MS = 20_000
const RETRYABLE_CLIENT_LIST_STATUSES = new Set([401, 403, 429, 502, 503, 504])
const RESUME_SERVICE_TOKEN_ID_ENV = "CHAD_AMP_RESUME_SERVICE_TOKEN_ID"
const RESUME_POLICY_ID_ENV = "CHAD_AMP_RESUME_POLICY_ID"
const GRANTS = [
  { _tag: "Workspace" },
  { _tag: "Executor", machineIds: ["nix-desktop"] },
  { _tag: "Admin", machineIds: ["nix-desktop"] },
]

const ProvisionStage = Schema.Literals([
  "args",
  "fixed_identity",
  "isolation_gate",
  "resume_config",
  "browser_config",
  "owner_config",
  "preflight_ui",
  "cloudflare_account",
  "cloudflare_application",
  "cloudflare_policy",
  "cloudflare_token",
  "resume_policy",
  "resume_token",
  "create_service_token",
  "verify_token",
  "create_policy",
  "verify_policy",
  "rotate_service_token",
  "verify_rotation",
  "list_clients",
  "issue_client",
  "browser_apply",
])
type ProvisionStage = typeof ProvisionStage.Type

const ProvisionReason = Schema.Literals([
  "invalid_args",
  "invalid_fixed_identity",
  "isolation_unverified",
  "missing_resume_service_token_id",
  "missing_resume_policy_id",
  "invalid_resume_service_token_id",
  "invalid_resume_policy_id",
  "missing_browser_tab",
  "invalid_browser_tab",
  "missing_owner_token",
  "preflight_failed",
  "inventory_limit",
  "account_mismatch",
  "application_invalid",
  "existing_policy_missing",
  "existing_policy_changed",
  "policy_missing",
  "policy_invalid",
  "policy_precedence_missing",
  "token_missing",
  "token_invalid",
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

export class ProvisionError extends Schema.TaggedError<ProvisionError>()(
  "ProvisionError",
  {
    stage: ProvisionStage,
    reason: ProvisionReason,
    serviceTokenId: Schema.optionalKey(Schema.String),
    serviceTokenClientId: Schema.optionalKey(Schema.String),
    policyId: Schema.optionalKey(Schema.String),
    clientId: Schema.optionalKey(Schema.String),
    inspectBeforeRetry: Schema.optionalKey(Schema.Boolean),
    httpStatus: Schema.optionalKey(Schema.Number),
  },
) {}

interface KnownIds {
  serviceTokenId?: string
  serviceTokenClientId?: string
  policyId?: string
  clientId?: string
}

const safeHttpStatus = (value: unknown) =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= 100 &&
  value <= 599
    ? value
    : undefined

const errorHttpStatus = (error: unknown) => {
  if (typeof error !== "object" || error === null || !("status" in error)) {
    return undefined
  }
  return safeHttpStatus(error.status)
}

const failure = (
  stage: ProvisionStage,
  reason: ProvisionReason,
  known: KnownIds,
  inspectBeforeRetry = false,
  httpStatus?: number,
) => {
  const status = safeHttpStatus(httpStatus)
  return new ProvisionError({
    stage,
    reason,
    ...known,
    ...(inspectBeforeRetry ? { inspectBeforeRetry: true } : {}),
    ...(status === undefined ? {} : { httpStatus: status }),
  })
}

const mapFailure =
  (
    stage: ProvisionStage,
    reason: ProvisionReason,
    known: KnownIds,
    inspectBeforeRetry = false,
  ) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.mapError((error) =>
        failure(
          stage,
          reason,
          known,
          inspectBeforeRetry,
          errorHttpStatus(error),
        ),
      ),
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

export const parseProvisionArgs = (args: ReadonlyArray<string>) => {
  if (args.length === 0) {
    return { valid: true as const, mode: "plan" as const }
  }
  if (args.length === 1 && args[0] === "--apply") {
    return { valid: true as const, mode: "apply" as const }
  }
  if (
    args.length === 2 &&
    args.includes("--apply") &&
    args.includes("--resume")
  ) {
    return { valid: true as const, mode: "resume" as const }
  }
  return { valid: false as const, mode: "invalid" as const }
}

export type ProvisionArgs = ReturnType<typeof parseProvisionArgs>

const UUID = Schema.String.check(Schema.isUUID())

export const loadResumeTargets = Effect.fn("Provision.loadResumeTargets")(
  function* (known: KnownIds) {
    const rawServiceTokenId = yield* Config.String(
      RESUME_SERVICE_TOKEN_ID_ENV,
    ).pipe(
      mapFailure("resume_config", "missing_resume_service_token_id", known),
    )
    const rawPolicyId = yield* Config.String(RESUME_POLICY_ID_ENV).pipe(
      mapFailure("resume_config", "missing_resume_policy_id", known),
    )
    const serviceTokenId = yield* Schema.decodeUnknownEffect(UUID)(
      rawServiceTokenId,
    ).pipe(
      Effect.mapError(() =>
        failure("resume_config", "invalid_resume_service_token_id", known),
      ),
    )
    const policyId = yield* Schema.decodeUnknownEffect(UUID)(rawPolicyId).pipe(
      Effect.mapError(() =>
        failure("resume_config", "invalid_resume_policy_id", known),
      ),
    )
    known.serviceTokenId = serviceTokenId
    known.policyId = policyId
    return { serviceTokenId, policyId }
  },
)

const loadGateAndBrowser = Effect.fn("Provision.loadGateAndBrowser")(function* (
  known: KnownIds,
) {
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
  return browserOptions
})

const loadOwnerToken = Effect.fn("Provision.loadOwnerToken")(function* (
  known: KnownIds,
) {
  return yield* Config.Redacted("OWNER_API_TOKEN").pipe(
    mapFailure("owner_config", "missing_owner_token", known),
  )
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
  duration: Schema.optional(Schema.NullOr(Schema.String)),
  expiresAt: Schema.optional(Schema.NullOr(Schema.String)),
  enabled: Schema.optional(Schema.NullOr(Schema.Boolean)),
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
  timeout: Duration.Input,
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
        orElse: (response) =>
          Effect.fail(
            failure(
              stage,
              "http_status",
              known,
              true,
              safeHttpStatus(response.status),
            ),
          ),
      }),
    ),
    Effect.mapError((error) =>
      error instanceof ProvisionError
        ? error
        : failure(stage, "transport_error", known, true),
    ),
    Effect.timeoutOption(timeout),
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

const verifyApplication = Effect.fn("Provision.verifyApplication")(function* (
  accountId: string,
  known: KnownIds,
) {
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
  inspectBeforeRetry = false,
) {
  return yield* access.listAccessApplicationPoliciesForAccount
    .items({ accountId, appId: APP_ID, perPage: 100 })
    .pipe(
      Stream.take(MAX_INVENTORY + 1),
      Stream.mapEffect((row) => Schema.decodeUnknownEffect(PolicySchema)(row)),
      Stream.runCollect,
      mapFailure(
        "cloudflare_policy",
        "request_failed",
        known,
        inspectBeforeRetry,
      ),
      Effect.flatMap((rows) =>
        rows.length > MAX_INVENTORY
          ? Effect.fail(
              failure(
                "cloudflare_policy",
                "inventory_limit",
                known,
                inspectBeforeRetry,
              ),
            )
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

type ServiceTokenRow = typeof ServiceTokenSchema.Type
type PolicyRow = typeof PolicySchema.Type

export const validateResumeToken = Effect.fn("Provision.validateResumeToken")(
  function* (
    tokens: ReadonlyArray<ServiceTokenRow>,
    freshToken: ServiceTokenRow,
    serviceTokenId: string,
    known: KnownIds,
  ) {
    const namedTokens = tokens.filter(
      (token) => token.name === SERVICE_TOKEN_NAME,
    )
    if (
      namedTokens.length > 1 ||
      namedTokens.some((token) => token.id !== serviceTokenId)
    ) {
      return yield* failure("resume_token", "duplicate_service_token", known)
    }
    const listed = tokens.find((token) => token.id === serviceTokenId)
    if (listed === undefined) {
      return yield* failure("resume_token", "token_missing", known)
    }
    if (
      listed.name !== SERVICE_TOKEN_NAME ||
      typeof listed.clientId !== "string" ||
      listed.clientId.length === 0 ||
      freshToken.id !== serviceTokenId ||
      freshToken.name !== SERVICE_TOKEN_NAME ||
      freshToken.clientId !== listed.clientId ||
      freshToken.enabled === false
    ) {
      return yield* failure("resume_token", "token_invalid", known)
    }
    return {
      clientId: listed.clientId,
      expiresAt:
        freshToken.expiresAt ?? freshToken.duration ?? SERVICE_TOKEN_DURATION,
    }
  },
)

export const validateResumePolicy = Effect.fn("Provision.validateResumePolicy")(
  function* (
    policies: ReadonlyArray<PolicyRow>,
    target: {
      readonly serviceTokenId: string
      readonly policyId: string
    },
    known: KnownIds,
  ) {
    if (target.policyId === EXISTING_POLICY_ID) {
      return yield* failure("resume_policy", "policy_invalid", known)
    }
    const gateway = policies.find((policy) => policy.id === EXISTING_POLICY_ID)
    if (gateway === undefined) {
      return yield* failure("resume_policy", "existing_policy_missing", known)
    }
    const namedPolicies = policies.filter(
      (policy) => policy.name === SERVICE_TOKEN_NAME,
    )
    if (
      namedPolicies.length > 1 ||
      namedPolicies.some((policy) => policy.id !== target.policyId)
    ) {
      return yield* failure("resume_policy", "duplicate_policy", known)
    }
    const policy = policies.find((row) => row.id === target.policyId)
    if (policy === undefined) {
      return yield* failure("resume_policy", "policy_missing", known)
    }
    const precedence = policy.precedence
    if (
      policy.name !== SERVICE_TOKEN_NAME ||
      policy.decision !== "non_identity" ||
      typeof precedence !== "number" ||
      (policy.exclude?.length ?? 0) !== 0 ||
      (policy.require?.length ?? 0) !== 0
    ) {
      return yield* failure("resume_policy", "policy_invalid", known)
    }
    const include = policy.include
    if (include === undefined || include === null) {
      return yield* failure("resume_policy", "policy_invalid", known)
    }
    const decodedInclude = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([ServiceTokenRule]),
      { onExcessProperty: "error" },
    )(include).pipe(mapFailure("resume_policy", "policy_invalid", known))
    const [rule] = decodedInclude
    if (rule.serviceToken.tokenId !== target.serviceTokenId) {
      return yield* failure("resume_policy", "policy_invalid", known)
    }
    return {
      precedence,
      gatewaySnapshot: policySnapshot(gateway),
      policySnapshot: policySnapshot(policy),
    }
  },
)

export const isRetryableClientListError = (error: ProvisionError) => {
  if (error.reason === "transport_error" || error.reason === "timeout") {
    return true
  }
  return (
    error.reason === "http_status" &&
    error.httpStatus !== undefined &&
    RETRYABLE_CLIENT_LIST_STATUSES.has(error.httpStatus)
  )
}

const clientListReadinessSchedule = Schedule.exponential("2 seconds").pipe(
  Schedule.jittered,
  Schedule.upTo({ times: 8 }),
)

const listClientsOnce = Effect.fn("Provision.listClients")(function* (
  ownerToken: Redacted.Redacted<string>,
  cfClientId: string,
  cfClientSecret: Redacted.Redacted<string>,
  known: KnownIds,
): Effect.fn.Return<void, ProvisionError, HttpClient.HttpClient> {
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
      Duration.millis(LIST_CLIENTS_ATTEMPT_TIMEOUT_MS),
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
})

const listClientsReady = Effect.fn("Provision.listClientsReady")(function* (
  ownerToken: Redacted.Redacted<string>,
  cfClientId: string,
  cfClientSecret: Redacted.Redacted<string>,
  known: KnownIds,
): Effect.fn.Return<void, ProvisionError, HttpClient.HttpClient> {
  let lastError: ProvisionError | undefined
  const attempt = listClientsOnce(
    ownerToken,
    cfClientId,
    cfClientSecret,
    known,
  ).pipe(
    Effect.tapError((error) =>
      Effect.sync(() => {
        lastError = error
      }),
    ),
    Effect.retry({
      while: isRetryableClientListError,
      schedule: clientListReadinessSchedule,
    }),
  )
  yield* attempt.pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(LIST_CLIENTS_BUDGET_MS),
      orElse: () =>
        lastError === undefined
          ? Effect.fail(failure("list_clients", "timeout", known, true))
          : Effect.fail(lastError),
    }),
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

const finishProvisioning = Effect.fn("Provision.finish")(function* (
  known: KnownIds,
  browserOptions: Browser.BrowserOptions,
  ownerToken: Redacted.Redacted<string>,
  cfClientId: string,
  cfClientSecret: Redacted.Redacted<string>,
  identity: {
    readonly serviceTokenId: string
    readonly serviceTokenExpiresAt: string
    readonly policyId: string
    readonly policyPrecedence: number
  },
) {
  known.serviceTokenClientId = cfClientId
  known.clientId = CLIENT_ID
  yield* listClientsReady(ownerToken, cfClientId, cfClientSecret, known)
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
    "20 seconds",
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
      serviceTokenId: identity.serviceTokenId,
      serviceTokenClientId: cfClientId,
      serviceTokenExpiresAt: identity.serviceTokenExpiresAt,
      policyId: identity.policyId,
      policyPrecedence: identity.policyPrecedence,
      clientId: CLIENT_ID,
      clientExpiresAt: issue.metadata.expiresAt,
    }),
  )
})

const applyFresh = Effect.fn("Provision.applyFresh")(function* () {
  const known: KnownIds = {}
  const browserOptions = yield* loadGateAndBrowser(known)
  const environment = yield* CloudflareEnvironment
  const { accountId } = yield* environment
  if (accountId !== ACCOUNT_ID) {
    return yield* failure("cloudflare_account", "account_mismatch", known)
  }
  yield* verifyApplication(accountId, known)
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
  const ownerToken = yield* loadOwnerToken(known)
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
  yield* finishProvisioning(
    known,
    browserOptions,
    ownerToken,
    cfClientId,
    cfClientSecret,
    {
      serviceTokenId: createdToken.id,
      serviceTokenExpiresAt: tokenExpiresAt,
      policyId,
      policyPrecedence: nextPrecedence,
    },
  )
})

const applyResume = Effect.fn("Provision.applyResume")(function* () {
  const known: KnownIds = {}
  const target = yield* loadResumeTargets(known)
  const browserOptions = yield* loadGateAndBrowser(known)
  const environment = yield* CloudflareEnvironment
  const { accountId } = yield* environment
  if (accountId !== ACCOUNT_ID) {
    return yield* failure("cloudflare_account", "account_mismatch", known)
  }
  yield* verifyApplication(accountId, known)
  const policies = yield* listPolicies(accountId, known)
  const policy = yield* validateResumePolicy(policies, target, known)
  const tokens = yield* listServiceTokens(accountId, known)
  const freshTokenRaw = yield* access
    .getAccessServiceTokenForAccount({
      accountId,
      serviceTokenId: target.serviceTokenId,
    })
    .pipe(mapFailure("resume_token", "request_failed", known))
  const freshToken = yield* Schema.decodeUnknownEffect(ServiceTokenSchema)(
    freshTokenRaw,
  ).pipe(mapFailure("resume_token", "response_invalid", known))
  const token = yield* validateResumeToken(
    tokens,
    freshToken,
    target.serviceTokenId,
    known,
  )
  known.serviceTokenClientId = token.clientId
  const ownerToken = yield* loadOwnerToken(known)
  const rotated = yield* access
    .rotateAccessServiceToken({
      accountId,
      serviceTokenId: target.serviceTokenId,
    })
    .pipe(
      CloudflareRetry.none,
      mapFailure("rotate_service_token", "request_failed", known, true),
    )
  if (
    rotated.id !== target.serviceTokenId ||
    rotated.clientId !== token.clientId ||
    rotated.name !== SERVICE_TOKEN_NAME ||
    rotated.enabled === false
  ) {
    return yield* failure(
      "rotate_service_token",
      "response_invalid",
      known,
      true,
    )
  }
  const rawSecret = rotated.clientSecret
  if (typeof rawSecret !== "string" || rawSecret.length === 0) {
    return yield* failure(
      "rotate_service_token",
      "response_invalid",
      known,
      true,
    )
  }
  const cfClientSecret = Redacted.make(rawSecret)
  const policiesAfter = yield* listPolicies(accountId, known, true)
  const gatewayAfter = policiesAfter.find(
    (row) => row.id === EXISTING_POLICY_ID,
  )
  if (
    gatewayAfter === undefined ||
    policySnapshot(gatewayAfter) !== policy.gatewaySnapshot
  ) {
    return yield* failure(
      "verify_rotation",
      "existing_policy_changed",
      known,
      true,
    )
  }
  const policyAfter = policiesAfter.find((row) => row.id === target.policyId)
  if (
    policyAfter === undefined ||
    policySnapshot(policyAfter) !== policy.policySnapshot
  ) {
    return yield* failure("verify_rotation", "policy_invalid", known, true)
  }
  yield* finishProvisioning(
    known,
    browserOptions,
    ownerToken,
    token.clientId,
    cfClientSecret,
    {
      serviceTokenId: target.serviceTokenId,
      serviceTokenExpiresAt: token.expiresAt,
      policyId: target.policyId,
      policyPrecedence: policy.precedence,
    },
  )
})

if (import.meta.main) {
  const CloudflareLive = CloudflareApiLive().pipe(
    Layer.provide(AuthProvidersLive),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(BunServices.layer),
    Layer.provide(SecureRandom.layerWebCrypto),
  )

  const parsedArgs = parseProvisionArgs(process.argv.slice(2))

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
    if (!parsedArgs.valid) {
      return yield* failure("args", "invalid_args", {})
    }
    if (parsedArgs.mode === "plan") {
      const browserOptions = yield* loadBrowserOptions({})
      const preflight = yield* Browser.preflight(browserOptions).pipe(
        Effect.mapError((error) => failure("preflight_ui", error.reason, {})),
      )
      yield* plan(browserOptions.tab, preflight)
      return
    }
    if (parsedArgs.mode === "resume") {
      return yield* applyResume().pipe(Effect.provide(CloudflareLive))
    }
    return yield* applyFresh().pipe(Effect.provide(CloudflareLive))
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
            serviceTokenClientId: error.serviceTokenClientId,
            policyId: error.policyId,
            clientId: error.clientId,
            inspectBeforeRetry: error.inspectBeforeRetry === true,
            httpStatus: error.httpStatus,
          }),
        ).pipe(Effect.andThen(Effect.fail(error))),
      ),
    ),
  )
}
