import { Clock, Context, Effect, Layer, Redacted, Schema } from "effect"
import { MachineId } from "../execution/Protocol.ts"
import { Identifier, StoredRevision } from "../persistence/Model.ts"
import { AuthenticationError, CredentialCrypto } from "./Authentication.ts"

export const ClientId = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}$/),
).pipe(Schema.brand("ClientId"))
export type ClientId = typeof ClientId.Type

const MachineIds = Schema.Array(MachineId).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(64),
)

export const ClientGrant = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("Workspace") }),
  Schema.Struct({
    _tag: Schema.Literal("Executor"),
    machineIds: MachineIds,
  }),
  Schema.Struct({
    _tag: Schema.Literal("Admin"),
    machineIds: MachineIds,
  }),
  Schema.Struct({
    _tag: Schema.Literal("Connector"),
    workspaceId: Identifier,
    connectorId: MachineId,
    ownershipGeneration: Schema.optionalKey(StoredRevision),
    connectionIds: Schema.Array(Identifier).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(64),
    ),
  }),
])
export type ClientGrant = typeof ClientGrant.Type

export const ClientGrants = Schema.Array(ClientGrant).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(16),
)
export const ClientTimestamp = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
)

export const ClientPrincipal = Schema.Struct({
  _tag: Schema.Literal("Client"),
  clientId: ClientId,
  grants: ClientGrants,
})
export interface ClientPrincipal extends Schema.Schema.Type<
  typeof ClientPrincipal
> {}

const Name = Schema.NonEmptyString.check(Schema.isMaxLength(256))
const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

export const ClientCredentialRecord = Schema.Struct({
  clientId: ClientId,
  name: Name,
  credentialHash: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  grants: ClientGrants,
  revoked: Schema.Boolean,
  expiresAt: ClientTimestamp,
})
export interface ClientCredentialRecord extends Schema.Schema.Type<
  typeof ClientCredentialRecord
> {}

export const ClientCredentialMetadata = Schema.Struct({
  clientId: ClientId,
  name: Name,
  grants: ClientGrants,
  revoked: Schema.Boolean,
  revokedAt: Schema.NullOr(ClientTimestamp),
  expiresAt: ClientTimestamp,
  revision: Revision,
  createdAt: ClientTimestamp,
  updatedAt: ClientTimestamp,
})
export interface ClientCredentialMetadata extends Schema.Schema.Type<
  typeof ClientCredentialMetadata
> {}

export class ClientCredentialError extends Schema.TaggedError<ClientCredentialError>()(
  "ClientCredentialError",
  {
    reason: Schema.Literals([
      "invalid_input",
      "not_found",
      "conflict",
      "unavailable",
      "corrupt_store",
    ]),
  },
) {}

export const ClientCredentialIssueInput = Schema.Struct({
  clientId: ClientId,
  name: Name,
  grants: ClientGrants,
  expiresAt: ClientTimestamp,
})
export interface ClientCredentialIssueInput extends Schema.Schema.Type<
  typeof ClientCredentialIssueInput
> {}

// Browser approval accepts only a new phone identity and a public verifier.
// Grants and credential lifetime are server-owned, never URL parameters.
export const WorkspaceConnectInput = Schema.Struct({
  clientId: ClientId.check(
    Schema.isPattern(
      /^phone-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    ),
  ),
  name: Name,
  credentialHash: ClientCredentialRecord.fields.credentialHash,
  approvalExpiresAt: ClientTimestamp,
})
export type WorkspaceConnectInput = typeof WorkspaceConnectInput.Type

export const ClientCredentialListInput = Schema.Struct({
  after: Schema.NullOr(ClientId),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
})
export interface ClientCredentialListInput extends Schema.Schema.Type<
  typeof ClientCredentialListInput
> {}

export const ClientCredentialUpdateInput = Schema.Struct({
  clientId: ClientId,
  expectedRevision: Revision,
  grants: ClientGrants,
  expiresAt: ClientTimestamp,
})
export interface ClientCredentialUpdateInput extends Schema.Schema.Type<
  typeof ClientCredentialUpdateInput
> {}

export const ClientCredentialRevisionInput = Schema.Struct({
  clientId: ClientId,
  expectedRevision: Revision,
})
export interface ClientCredentialRevisionInput extends Schema.Schema.Type<
  typeof ClientCredentialRevisionInput
> {}

export class ClientCredentialStore extends Context.Service<
  ClientCredentialStore,
  {
    readonly issue: (input: ClientCredentialIssueInput) => Effect.Effect<
      {
        readonly credential: Redacted.Redacted<string>
        readonly metadata: ClientCredentialMetadata
      },
      ClientCredentialError
    >
    readonly connectWorkspace: (
      input: WorkspaceConnectInput,
    ) => Effect.Effect<ClientCredentialMetadata, ClientCredentialError>
    readonly list: (input: ClientCredentialListInput) => Effect.Effect<
      {
        readonly items: ReadonlyArray<ClientCredentialMetadata>
        readonly next: ClientId | null
      },
      ClientCredentialError
    >
    readonly update: (
      input: ClientCredentialUpdateInput,
    ) => Effect.Effect<ClientCredentialMetadata, ClientCredentialError>
    readonly rotate: (input: ClientCredentialRevisionInput) => Effect.Effect<
      {
        readonly credential: Redacted.Redacted<string>
        readonly metadata: ClientCredentialMetadata
      },
      ClientCredentialError
    >
    readonly revoke: (
      input: ClientCredentialRevisionInput,
    ) => Effect.Effect<ClientCredentialMetadata, ClientCredentialError>
  }
>()("chad/cloud/auth/ClientCredentialStore") {}

export class ClientCredentials extends Context.Service<
  ClientCredentials,
  {
    readonly find: (
      clientId: ClientId,
    ) => Effect.Effect<ClientCredentialRecord | undefined, AuthenticationError>
  }
>()("chad/cloud/auth/ClientCredentials") {}

export class ClientAuthentication extends Context.Service<
  ClientAuthentication,
  {
    readonly verify: (input: {
      readonly clientId: ClientId
      readonly bearer: Redacted.Redacted<string> | undefined
    }) => Effect.Effect<ClientPrincipal, AuthenticationError>
  }
>()("chad/cloud/auth/ClientAuthentication") {
  static layer = Layer.effect(
    ClientAuthentication,
    Effect.gen(function* () {
      const credentials = yield* ClientCredentials
      const crypto = yield* CredentialCrypto
      return ClientAuthentication.of({
        verify: Effect.fn("ClientAuthentication.verify")(function* (input) {
          if (input.bearer === undefined) {
            return yield* new AuthenticationError({
              reason: "unauthenticated",
            })
          }
          const record = yield* credentials.find(input.clientId)
          if (
            record === undefined ||
            record.clientId !== input.clientId ||
            record.revoked
          ) {
            return yield* new AuthenticationError({
              reason: "unauthenticated",
            })
          }
          const now = yield* Clock.currentTimeMillis
          if (now >= record.expiresAt) {
            return yield* new AuthenticationError({
              reason: "unauthenticated",
            })
          }
          const received = yield* crypto.hash(input.bearer)
          if (!crypto.matches(record.credentialHash, received)) {
            return yield* new AuthenticationError({
              reason: "unauthenticated",
            })
          }
          return {
            _tag: "Client",
            clientId: record.clientId,
            grants: [...record.grants],
          } satisfies ClientPrincipal
        }),
      })
    }),
  )
}
