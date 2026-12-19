import { Effect, Redacted } from "effect"
import { expect, it } from "vitest"
import { parseConfiguration } from "../src/auth/Configuration.ts"

it("fails closed on partial Access configuration and invalid origins without leaking secrets", async () => {
  const ownerToken = "configuration-fixture-owner-token-".repeat(2)
  const valid = {
    ownerToken,
    dashboardOrigin: "https://chad.example",
  }
  const configuration = await Effect.runPromise(parseConfiguration(valid))
  expect(Redacted.value(configuration.authentication.ownerToken)).toBe(
    ownerToken,
  )
  expect(JSON.stringify(configuration)).not.toContain(ownerToken)
  for (const invalid of [
    { ...valid, ownerToken: "short" },
    { ...valid, accessIssuer: "https://team.cloudflareaccess.com" },
    { ...valid, dashboardOrigin: "https://chad.example/path" },
    { ...valid, dashboardOrigin: "https://owner@chad.example" },
    { ...valid, dashboardOrigin: "http://chad.example" },
  ]) {
    const failure = await Effect.runPromise(
      Effect.flip(parseConfiguration(invalid)),
    )
    expect(failure.reason).toBe("invalid_configuration")
    expect(JSON.stringify(failure)).not.toContain(ownerToken)
  }
})
