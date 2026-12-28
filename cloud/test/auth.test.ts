import { Effect, Layer, Redacted } from "effect"
import { expect, it } from "vitest"
import {
  AccessTokens,
  Authentication,
  AuthenticationError,
  CredentialCrypto,
  MachineCredentials,
  type Credentials,
} from "../src/auth/Authentication.ts"
import { ClientId } from "../src/auth/ClientCredentials.ts"
import { CredentialCryptoLive } from "../src/auth/Crypto.ts"
import { credentialsFromRequest, sameOriginMutation } from "../src/auth/Http.ts"

const ownerToken = Redacted.make("owner-fixture-token-".repeat(4))
const machineToken = Redacted.make("machine-fixture-token-".repeat(4))
const credentials = (
  bearer: Redacted.Redacted<string> | undefined,
  machineId?: string,
): Credentials => ({ bearer, machineId, access: undefined })

const machineCredentials = Layer.effect(
  MachineCredentials,
  Effect.gen(function* () {
    const crypto = yield* CredentialCrypto
    const hash = yield* crypto.hash(machineToken)
    return MachineCredentials.of({
      find: (machineId) => {
        if (machineId === "desktop") {
          return Effect.succeed({ hash, revoked: false })
        }
        if (machineId === "revoked") {
          return Effect.succeed({ hash, revoked: true })
        }
        return Effect.succeed(undefined)
      },
    })
  }),
).pipe(Layer.provide(CredentialCryptoLive))

const authenticated = Authentication.layer({
  ownerToken,
  accessOwnerSubject: "owner-subject",
}).pipe(
  Layer.provide(
    Layer.mergeAll(
      CredentialCryptoLive,
      machineCredentials,
      Layer.succeed(AccessTokens, {
        verify: (token) =>
          Redacted.value(token) === "fixture-owner-access"
            ? Effect.succeed({ subject: "owner-subject" })
            : Effect.fail(
                new AuthenticationError({ reason: "unauthenticated" }),
              ),
      }),
    ),
  ),
)

it("separates owner, machine and dashboard identities and rejects revoked credentials", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const auth = yield* Authentication
      expect(yield* auth.owner(credentials(ownerToken))).toEqual({
        _tag: "Owner",
      })
      expect(yield* auth.machine(credentials(machineToken, "desktop"))).toEqual(
        { _tag: "Machine", machineId: "desktop" },
      )
      expect(
        (yield* Effect.flip(auth.machine(credentials(machineToken, "revoked"))))
          .reason,
      ).toBe("unauthenticated")
      expect(
        (yield* Effect.flip(
          auth.machine(credentials(machineToken, "another-machine")),
        )).reason,
      ).toBe("unauthenticated")
      expect(
        (yield* Effect.flip(auth.owner(credentials(machineToken)))).reason,
      ).toBe("unauthenticated")
      const dashboard: Credentials = {
        bearer: undefined,
        machineId: undefined,
        access: Redacted.make("fixture-owner-access"),
      }
      expect(yield* auth.dashboard(dashboard)).toEqual({
        _tag: "Dashboard",
      })
      expect((yield* Effect.flip(auth.owner(dashboard))).reason).toBe(
        "unauthenticated",
      )
      expect(
        (yield* Effect.flip(
          auth.dashboard({ ...dashboard, bearer: machineToken }),
        )).reason,
      ).toBe("unauthenticated")
      const clientId = ClientId.make("amp-test")
      expect(
        (yield* Effect.flip(
          auth.owner({
            bearer: ownerToken,
            access: undefined,
            machineId: undefined,
            clientId,
          }),
        )).reason,
      ).toBe("unauthenticated")
      expect(
        (yield* Effect.flip(auth.dashboard({ ...dashboard, clientId }))).reason,
      ).toBe("unauthenticated")
      expect(
        (yield* Effect.flip(
          auth.machine({
            bearer: machineToken,
            access: undefined,
            machineId: "desktop",
            clientId,
          }),
        )).reason,
      ).toBe("unauthenticated")
    }).pipe(Effect.provide(authenticated)),
  )
})

it("issues redacted machine credentials and compares only well-formed hashes", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const crypto = yield* CredentialCrypto
      const issued = yield* crypto.issue
      expect(
        crypto.matches(issued.hash, yield* crypto.hash(issued.token)),
      ).toBe(true)
      expect(
        crypto.matches(issued.hash, yield* crypto.hash(machineToken)),
      ).toBe(false)
      expect(crypto.matches("", "")).toBe(false)
      expect(JSON.stringify(issued)).not.toContain(Redacted.value(issued.token))
    }).pipe(Effect.provide(CredentialCryptoLive)),
  )
})

it("rejects malformed credentials and requires same-origin dashboard mutations", async () => {
  const malformed = new Request("https://chad.example/api/notes", {
    headers: { authorization: "Basic fixture" },
  })
  const error = await Effect.runPromise(
    Effect.flip(credentialsFromRequest(malformed)),
  )
  expect(error.reason).toBe("unauthenticated")
  const post = (origin?: string) =>
    new Request("https://chad.example/api/notes/capture", {
      method: "POST",
      headers: origin === undefined ? {} : { origin },
    })
  expect(sameOriginMutation(post(), ["https://chad.example"])).toBe(false)
  expect(
    sameOriginMutation(post("https://attacker.example"), [
      "https://chad.example",
    ]),
  ).toBe(false)
  expect(
    sameOriginMutation(post("https://chad.example"), ["https://chad.example"]),
  ).toBe(true)
  const ambiguous = new Request("https://chad.example/api/todos", {
    headers: {
      authorization: "Bearer client-token",
      "x-chad-client-id": "amp-test",
      "x-chad-machine-id": "desktop",
    },
  })
  expect(
    (await Effect.runPromise(Effect.flip(credentialsFromRequest(ambiguous))))
      .reason,
  ).toBe("unauthenticated")
  const missingBearer = new Request("https://chad.example/api/todos", {
    headers: { "x-chad-client-id": "amp-test" },
  })
  expect(
    (
      await Effect.runPromise(
        Effect.flip(credentialsFromRequest(missingBearer)),
      )
    ).reason,
  ).toBe("unauthenticated")
  const clientWithAccess = new Request("https://chad.example/api/todos", {
    headers: {
      authorization: "Bearer client-token",
      "x-chad-client-id": "amp-test",
      "cf-access-jwt-assertion": "supplementary-edge-assertion",
    },
  })
  const parsed = await Effect.runPromise(
    credentialsFromRequest(clientWithAccess),
  )
  expect(parsed.clientId).toBe("amp-test")
  expect(parsed.access).toBeDefined()
})
