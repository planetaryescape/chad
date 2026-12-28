import { ConfigProvider, Effect } from "effect"
import { expect, it } from "vitest"
import {
  isRetryableClientListError,
  loadResumeTargets,
  parseProvisionArgs,
  ProvisionError,
  validateResumePolicy,
  validateResumeToken,
} from "../scripts/provision-amp-client.ts"

const serviceTokenId = "d5dc610b-58f2-492b-9470-84f1a7a39613"
const policyId = "a2ec4aa1-ddc8-43c0-8229-be0a467c51de"
const gatewayPolicyId = "a6237e1c-ed3c-4a7f-acad-0b247a240cea"
const tokenName = "Chad Amp cloud personal"
const clientId = "amp-cloud-personal"

const provider = (env: Record<string, string>) =>
  ConfigProvider.fromEnv({ env })

const runFailure = async (
  effect: Effect.Effect<unknown, ProvisionError, never>,
) => {
  const result = await Effect.runPromise(Effect.result(effect))
  expect(result._tag).toBe("Failure")
  if (result._tag !== "Failure") throw new Error("expected failure")
  return result.failure
}

const gatewayPolicy = {
  id: gatewayPolicyId,
  name: "Moor chad gateway only",
  decision: "non_identity",
  precedence: 1,
  include: [{ anyValidServiceToken: {} }],
  exclude: [],
  require: [],
}

const targetPolicy = {
  id: policyId,
  name: tokenName,
  decision: "non_identity",
  precedence: 2,
  include: [{ serviceToken: { tokenId: serviceTokenId } }],
  exclude: [],
  require: [],
}

const listedToken = {
  id: serviceTokenId,
  name: tokenName,
  clientId,
  duration: "8760h",
  expiresAt: "2027-12-28T00:00:00Z",
  enabled: true,
}

it("requires explicit apply resume arguments and UUID resume targets", async () => {
  expect(parseProvisionArgs([])).toEqual({ valid: true, mode: "plan" })
  expect(parseProvisionArgs(["--apply"])).toEqual({
    valid: true,
    mode: "apply",
  })
  expect(parseProvisionArgs(["--apply", "--resume"])).toEqual({
    valid: true,
    mode: "resume",
  })
  expect(parseProvisionArgs(["--resume"])).toEqual({
    valid: false,
    mode: "invalid",
  })
  expect(parseProvisionArgs(["--apply", "--apply"])).toEqual({
    valid: false,
    mode: "invalid",
  })
  expect(parseProvisionArgs(["--apply", "--resume", "extra"])).toEqual({
    valid: false,
    mode: "invalid",
  })

  expect(
    await runFailure(
      loadResumeTargets({}).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, provider({})),
      ),
    ),
  ).toMatchObject({
    stage: "resume_config",
    reason: "missing_resume_service_token_id",
  })
  expect(
    await runFailure(
      loadResumeTargets({}).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          provider({ CHAD_AMP_RESUME_SERVICE_TOKEN_ID: serviceTokenId }),
        ),
      ),
    ),
  ).toMatchObject({
    stage: "resume_config",
    reason: "missing_resume_policy_id",
  })
  expect(
    await runFailure(
      loadResumeTargets({}).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          provider({
            CHAD_AMP_RESUME_SERVICE_TOKEN_ID: "not-a-uuid",
            CHAD_AMP_RESUME_POLICY_ID: policyId,
          }),
        ),
      ),
    ),
  ).toMatchObject({
    stage: "resume_config",
    reason: "invalid_resume_service_token_id",
  })
  expect(
    await runFailure(
      loadResumeTargets({}).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          provider({
            CHAD_AMP_RESUME_SERVICE_TOKEN_ID: serviceTokenId,
            CHAD_AMP_RESUME_POLICY_ID: "not-a-uuid",
          }),
        ),
      ),
    ),
  ).toMatchObject({
    stage: "resume_config",
    reason: "invalid_resume_policy_id",
  })

  const known: {
    serviceTokenId?: string
    policyId?: string
  } = {}
  const loaded = await Effect.runPromise(
    loadResumeTargets(known).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        provider({
          CHAD_AMP_RESUME_SERVICE_TOKEN_ID: serviceTokenId,
          CHAD_AMP_RESUME_POLICY_ID: policyId,
        }),
      ),
    ),
  )
  expect(loaded).toEqual({ serviceTokenId, policyId })
  expect(known).toEqual({ serviceTokenId, policyId })
})

it("validates the exact existing service token identity before rotation", async () => {
  const valid = await Effect.runPromise(
    validateResumeToken([listedToken], listedToken, serviceTokenId, {}),
  )
  expect(valid).toEqual({
    clientId,
    expiresAt: "2027-12-28T00:00:00Z",
  })

  expect(
    await runFailure(
      validateResumeToken(
        [listedToken, { ...listedToken, id: gatewayPolicyId }],
        listedToken,
        serviceTokenId,
        {},
      ),
    ),
  ).toMatchObject({ stage: "resume_token", reason: "duplicate_service_token" })
  expect(
    await runFailure(validateResumeToken([], listedToken, serviceTokenId, {})),
  ).toMatchObject({ stage: "resume_token", reason: "token_missing" })
  expect(
    await runFailure(
      validateResumeToken(
        [{ ...listedToken, name: "other token" }],
        listedToken,
        serviceTokenId,
        {},
      ),
    ),
  ).toMatchObject({ stage: "resume_token", reason: "token_invalid" })
  expect(
    await runFailure(
      validateResumeToken(
        [listedToken],
        { ...listedToken, clientId: "other-client" },
        serviceTokenId,
        {},
      ),
    ),
  ).toMatchObject({ stage: "resume_token", reason: "token_invalid" })
  expect(
    await runFailure(
      validateResumeToken(
        [listedToken],
        { ...listedToken, enabled: false },
        serviceTokenId,
        {},
      ),
    ),
  ).toMatchObject({ stage: "resume_token", reason: "token_invalid" })
})

it("validates the new policy includes only the configured service token", async () => {
  const valid = await Effect.runPromise(
    validateResumePolicy(
      [gatewayPolicy, targetPolicy],
      { serviceTokenId, policyId },
      {},
    ),
  )
  expect(valid.precedence).toBe(2)

  expect(
    await runFailure(
      validateResumePolicy([targetPolicy], { serviceTokenId, policyId }, {}),
    ),
  ).toMatchObject({
    stage: "resume_policy",
    reason: "existing_policy_missing",
  })
  expect(
    await runFailure(
      validateResumePolicy([gatewayPolicy], { serviceTokenId, policyId }, {}),
    ),
  ).toMatchObject({ stage: "resume_policy", reason: "policy_missing" })
  expect(
    await runFailure(
      validateResumePolicy(
        [gatewayPolicy, targetPolicy],
        { serviceTokenId, policyId: gatewayPolicyId },
        {},
      ),
    ),
  ).toMatchObject({ stage: "resume_policy", reason: "policy_invalid" })
  expect(
    await runFailure(
      validateResumePolicy(
        [gatewayPolicy, targetPolicy, { ...targetPolicy, id: serviceTokenId }],
        { serviceTokenId, policyId },
        {},
      ),
    ),
  ).toMatchObject({ stage: "resume_policy", reason: "duplicate_policy" })
  expect(
    await runFailure(
      validateResumePolicy(
        [
          gatewayPolicy,
          {
            ...targetPolicy,
            include: [{ serviceToken: { tokenId: gatewayPolicyId } }],
          },
        ],
        { serviceTokenId, policyId },
        {},
      ),
    ),
  ).toMatchObject({ stage: "resume_policy", reason: "policy_invalid" })
  expect(
    await runFailure(
      validateResumePolicy(
        [
          gatewayPolicy,
          {
            ...targetPolicy,
            include: [
              { serviceToken: { tokenId: serviceTokenId } },
              { serviceToken: { tokenId: serviceTokenId } },
            ],
          },
        ],
        { serviceTokenId, policyId },
        {},
      ),
    ),
  ).toMatchObject({ stage: "resume_policy", reason: "policy_invalid" })
  expect(
    await runFailure(
      validateResumePolicy(
        [
          gatewayPolicy,
          {
            ...targetPolicy,
            include: [
              {
                serviceToken: {
                  tokenId: serviceTokenId,
                  extra: "not-allowed",
                },
              },
            ],
          },
        ],
        { serviceTokenId, policyId },
        {},
      ),
    ),
  ).toMatchObject({ stage: "resume_policy", reason: "policy_invalid" })
  expect(
    await runFailure(
      validateResumePolicy(
        [gatewayPolicy, { ...targetPolicy, exclude: [{ everyone: {} }] }],
        { serviceTokenId, policyId },
        {},
      ),
    ),
  ).toMatchObject({ stage: "resume_policy", reason: "policy_invalid" })
  expect(
    await runFailure(
      validateResumePolicy(
        [gatewayPolicy, { ...targetPolicy, decision: "allow" }],
        { serviceTokenId, policyId },
        {},
      ),
    ),
  ).toMatchObject({ stage: "resume_policy", reason: "policy_invalid" })
})

it("retries only transient readonly client list failures", () => {
  for (const status of [401, 403, 429, 502, 503, 504]) {
    expect(
      isRetryableClientListError(
        new ProvisionError({
          stage: "list_clients",
          reason: "http_status",
          httpStatus: status,
        }),
      ),
    ).toBe(true)
  }
  for (const status of [400, 404, 500, 501]) {
    expect(
      isRetryableClientListError(
        new ProvisionError({
          stage: "list_clients",
          reason: "http_status",
          httpStatus: status,
        }),
      ),
    ).toBe(false)
  }
  expect(
    isRetryableClientListError(
      new ProvisionError({ stage: "list_clients", reason: "http_status" }),
    ),
  ).toBe(false)
  expect(
    isRetryableClientListError(
      new ProvisionError({
        stage: "list_clients",
        reason: "transport_error",
      }),
    ),
  ).toBe(true)
  expect(
    isRetryableClientListError(
      new ProvisionError({ stage: "list_clients", reason: "timeout" }),
    ),
  ).toBe(true)
  for (const reason of [
    "decode_error",
    "body_too_large",
    "response_invalid",
    "duplicate_client",
    "inventory_limit",
  ] as const) {
    expect(
      isRetryableClientListError(
        new ProvisionError({ stage: "list_clients", reason }),
      ),
    ).toBe(false)
  }
})
