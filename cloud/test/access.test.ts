import { Effect, Redacted } from "effect"
import { exportJWK, generateKeyPair, SignJWT } from "jose"
import { expect, it } from "vitest"
import { AccessTokensLive } from "../src/auth/Access.ts"
import { AccessTokens } from "../src/auth/Authentication.ts"

it("verifies Access JWTs and reuses public certificates without sharing request-owned I/O", async () => {
  const issuer = "https://access-fixture.cloudflareaccess.com"
  const audience = "fixture-audience"
  const pair = await generateKeyPair("RS256", { extractable: true })
  const publicKey = await exportJWK(pair.publicKey)
  let requests = 0
  const transport: typeof fetch = async (input) => {
    expect(String(input)).toBe(`${issuer}/cdn-cgi/access/certs`)
    requests += 1
    return Response.json({
      keys: [{ ...publicKey, kid: "fixture-key", alg: "RS256", use: "sig" }],
    })
  }
  const sign = (tokenAudience: string) =>
    new SignJWT({})
      .setProtectedHeader({ alg: "RS256", kid: "fixture-key" })
      .setIssuer(issuer)
      .setAudience(tokenAudience)
      .setSubject("owner-subject")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(pair.privateKey)
  const verify = (token: string) =>
    Effect.gen(function* () {
      const access = yield* AccessTokens
      return yield* access.verify(Redacted.make(token))
    }).pipe(Effect.provide(AccessTokensLive({ issuer, audience }, transport)))
  const token = await sign(audience)
  expect(await Effect.runPromise(verify(token))).toEqual({
    subject: "owner-subject",
  })
  expect(await Effect.runPromise(verify(token))).toEqual({
    subject: "owner-subject",
  })
  expect(requests).toBe(1)
  expect(
    (
      await Effect.runPromise(
        Effect.flip(verify(await sign("another-audience"))),
      )
    ).reason,
  ).toBe("unauthenticated")
  expect(requests).toBe(1)
})
