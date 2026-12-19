import { Effect, Layer, Redacted } from "effect"
import {
  createRemoteJWKSet,
  customFetch,
  errors,
  jwtVerify,
  jwksCache,
  type JWKSCacheInput,
} from "jose"
import { AccessTokens, AuthenticationError } from "./Authentication.ts"

const certificateCaches = new Map<string, JWKSCacheInput>()

const certificatesFor = (issuer: string): JWKSCacheInput => {
  const cached = certificateCaches.get(issuer)
  if (cached !== undefined) return cached
  if (certificateCaches.size >= 8) {
    const oldest = certificateCaches.keys().next()
    if (!oldest.done) certificateCaches.delete(oldest.value)
  }
  const cache: JWKSCacheInput = {}
  certificateCaches.set(issuer, cache)
  return cache
}

export const AccessTokensLive = (
  config: { readonly issuer: string; readonly audience: string } | undefined,
  transport?: typeof fetch,
) => {
  if (config === undefined) {
    return Layer.succeed(AccessTokens, {
      verify: () =>
        Effect.fail(new AuthenticationError({ reason: "unauthenticated" })),
    })
  }
  return Layer.effect(
    AccessTokens,
    Effect.gen(function* () {
      const issuer = yield* Effect.try({
        try: () => new URL(config.issuer),
        catch: () =>
          new AuthenticationError({ reason: "invalid_configuration" }),
      })
      if (
        issuer.protocol !== "https:" ||
        issuer.username !== "" ||
        issuer.password !== "" ||
        issuer.pathname !== "/" ||
        issuer.search !== "" ||
        issuer.hash !== "" ||
        config.audience.length === 0
      ) {
        return yield* new AuthenticationError({
          reason: "invalid_configuration",
        })
      }
      const keys = createRemoteJWKSet(
        new URL("/cdn-cgi/access/certs", issuer),
        {
          timeoutDuration: 5_000,
          [jwksCache]: certificatesFor(issuer.origin),
          ...(transport === undefined ? {} : { [customFetch]: transport }),
        },
      )
      return AccessTokens.of({
        verify: Effect.fn("AccessTokens.verify")(function* (token) {
          const verified = yield* Effect.tryPromise({
            try: () =>
              jwtVerify(Redacted.value(token), keys, {
                issuer: issuer.origin,
                audience: config.audience,
                algorithms: ["RS256"],
                requiredClaims: ["sub", "exp", "iat"],
              }),
            catch: (error) =>
              new AuthenticationError({
                reason:
                  error instanceof errors.JOSEError &&
                  !(error instanceof errors.JWKSTimeout)
                    ? "unauthenticated"
                    : "unavailable",
              }),
          })
          if (verified.payload.sub === undefined) {
            return yield* new AuthenticationError({
              reason: "unauthenticated",
            })
          }
          return { subject: verified.payload.sub }
        }),
      })
    }),
  )
}
