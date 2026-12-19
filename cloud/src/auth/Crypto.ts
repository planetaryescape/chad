import { timingSafeEqual } from "node:crypto"
import { Effect, Layer, Redacted, Schema } from "effect"
import { AuthenticationError, CredentialCrypto } from "./Authentication.ts"

const hexadecimal = (bytes: Uint8Array) =>
  [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("")

const isHash = Schema.is(
  Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
)

const hash = Effect.fn("CredentialCrypto.hash")(function* (
  token: Redacted.Redacted<string>,
) {
  const digest = yield* Effect.tryPromise({
    try: () =>
      crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(Redacted.value(token)),
      ),
    catch: () => new AuthenticationError({ reason: "unavailable" }),
  })
  return hexadecimal(new Uint8Array(digest))
})

export const CredentialCryptoLive = Layer.succeed(
  CredentialCrypto,
  CredentialCrypto.of({
    hash,
    matches: (left, right) => {
      if (!isHash(left) || !isHash(right)) {
        return false
      }
      return timingSafeEqual(
        new TextEncoder().encode(left),
        new TextEncoder().encode(right),
      )
    },
    issue: Effect.gen(function* () {
      const bytes = yield* Effect.try({
        try: () => crypto.getRandomValues(new Uint8Array(32)),
        catch: () => new AuthenticationError({ reason: "unavailable" }),
      })
      const token = Redacted.make(hexadecimal(bytes))
      return { token, hash: yield* hash(token) }
    }),
  }),
)
