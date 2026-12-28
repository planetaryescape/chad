import { Context, Effect, Layer, Redacted, Schema } from "effect"
import type { ClientId } from "./ClientCredentials.ts"

export class AuthenticationError extends Schema.TaggedError<AuthenticationError>()(
  "AuthenticationError",
  {
    reason: Schema.Literals([
      "unauthenticated",
      "forbidden",
      "unavailable",
      "invalid_configuration",
    ]),
  },
) {}

export class CredentialCrypto extends Context.Service<
  CredentialCrypto,
  {
    readonly hash: (
      token: Redacted.Redacted<string>,
    ) => Effect.Effect<string, AuthenticationError>
    readonly matches: (left: string, right: string) => boolean
    readonly issue: Effect.Effect<
      {
        readonly token: Redacted.Redacted<string>
        readonly hash: string
      },
      AuthenticationError
    >
  }
>()("chad/cloud/auth/CredentialCrypto") {}

export class MachineCredentials extends Context.Service<
  MachineCredentials,
  {
    readonly find: (
      machineId: string,
    ) => Effect.Effect<
      { readonly hash: string; readonly revoked: boolean } | undefined,
      AuthenticationError
    >
  }
>()("chad/cloud/auth/MachineCredentials") {}

export class AccessTokens extends Context.Service<
  AccessTokens,
  {
    readonly verify: (
      token: Redacted.Redacted<string>,
    ) => Effect.Effect<{ readonly subject: string }, AuthenticationError>
  }
>()("chad/cloud/auth/AccessTokens") {}

export interface Credentials {
  readonly bearer: Redacted.Redacted<string> | undefined
  readonly access: Redacted.Redacted<string> | undefined
  readonly machineId: string | undefined
  readonly clientId?: ClientId
}

export type Principal =
  | { readonly _tag: "Owner" }
  | { readonly _tag: "Dashboard" }
  | { readonly _tag: "Machine"; readonly machineId: string }

export class Authentication extends Context.Service<
  Authentication,
  {
    readonly owner: (
      credentials: Credentials,
    ) => Effect.Effect<Principal, AuthenticationError>
    readonly machine: (
      credentials: Credentials,
    ) => Effect.Effect<Principal, AuthenticationError>
    readonly dashboard: (
      credentials: Credentials,
    ) => Effect.Effect<Principal, AuthenticationError>
  }
>()("chad/cloud/auth/Authentication") {
  static layer = (config: {
    readonly ownerToken: Redacted.Redacted<string>
    readonly accessOwnerSubject?: string
  }) =>
    Layer.effect(
      Authentication,
      Effect.gen(function* () {
        const crypto = yield* CredentialCrypto
        const machines = yield* MachineCredentials
        const access = yield* AccessTokens
        if (Redacted.value(config.ownerToken).length < 32) {
          return yield* new AuthenticationError({
            reason: "invalid_configuration",
          })
        }
        const ownerHash = yield* crypto.hash(config.ownerToken)
        const owner = Effect.fn("Authentication.owner")(function* (
          credentials: Credentials,
        ) {
          if (credentials.clientId !== undefined) {
            return yield* new AuthenticationError({
              reason: "unauthenticated",
            })
          }
          if (credentials.bearer === undefined) {
            return yield* new AuthenticationError({
              reason: "unauthenticated",
            })
          }
          const received = yield* crypto.hash(credentials.bearer)
          if (!crypto.matches(ownerHash, received)) {
            return yield* new AuthenticationError({
              reason: "unauthenticated",
            })
          }
          return { _tag: "Owner" } satisfies Principal
        })
        return Authentication.of({
          owner,
          machine: Effect.fn("Authentication.machine")(function* (credentials) {
            if (
              credentials.clientId !== undefined ||
              credentials.bearer === undefined ||
              credentials.machineId === undefined
            ) {
              return yield* new AuthenticationError({
                reason: "unauthenticated",
              })
            }
            const stored = yield* machines.find(credentials.machineId)
            if (stored === undefined || stored.revoked) {
              return yield* new AuthenticationError({
                reason: "unauthenticated",
              })
            }
            const received = yield* crypto.hash(credentials.bearer)
            if (!crypto.matches(stored.hash, received)) {
              return yield* new AuthenticationError({
                reason: "unauthenticated",
              })
            }
            return {
              _tag: "Machine",
              machineId: credentials.machineId,
            } satisfies Principal
          }),
          dashboard: Effect.fn("Authentication.dashboard")(
            function* (credentials) {
              if (credentials.clientId !== undefined) {
                return yield* new AuthenticationError({
                  reason: "unauthenticated",
                })
              }
              if (credentials.bearer !== undefined) {
                return yield* owner(credentials)
              }
              if (
                credentials.access === undefined ||
                config.accessOwnerSubject === undefined
              ) {
                return yield* new AuthenticationError({
                  reason: "unauthenticated",
                })
              }
              const verified = yield* access.verify(credentials.access)
              if (verified.subject !== config.accessOwnerSubject) {
                return yield* new AuthenticationError({ reason: "forbidden" })
              }
              return { _tag: "Dashboard" } satisfies Principal
            },
          ),
        })
      }),
    )
}
