import { Effect, Option } from "effect"
import {
  AuthenticationError,
  type Credentials,
  type Principal,
} from "./Authentication.ts"
import { allows, type ClientCapability } from "./ClientAuthorization.ts"
import {
  ClientAuthentication,
  type ClientPrincipal,
} from "./ClientCredentials.ts"
import { credentialsFromRequest } from "./Http.ts"

export type AccessPrincipal = Principal | ClientPrincipal

export const authenticateClientCredentials = Effect.fn(
  "ClientAccess.authenticateClientCredentials",
)(function* (
  credentials: Credentials,
): Effect.fn.Return<ClientPrincipal | undefined, AuthenticationError> {
  if (credentials.clientId === undefined) return undefined
  const authentication = yield* Effect.serviceOption(ClientAuthentication)
  if (Option.isNone(authentication)) {
    return yield* new AuthenticationError({ reason: "unavailable" })
  }
  return yield* authentication.value.verify({
    clientId: credentials.clientId,
    bearer: credentials.bearer,
  })
})

export const authenticateClient = Effect.fn("ClientAccess.authenticateClient")(
  function* (
    request: Request,
  ): Effect.fn.Return<ClientPrincipal | undefined, AuthenticationError> {
    const credentials = yield* credentialsFromRequest(request)
    return yield* authenticateClientCredentials(credentials)
  },
)

export const requireCapability = (
  principal: ClientPrincipal,
  capability: ClientCapability,
) =>
  allows(principal, capability)
    ? Effect.void
    : Effect.fail(new AuthenticationError({ reason: "forbidden" }))

export const requireConnectorOwner = Effect.fnUntraced(function* (
  principal: ClientPrincipal,
  target: { readonly workspaceId: string; readonly connectionId: string },
) {
  const grants = principal.grants.flatMap((grant) =>
    grant._tag === "Connector" &&
    grant.workspaceId === target.workspaceId &&
    grant.connectionIds.includes(target.connectionId)
      ? [grant]
      : [],
  )
  const [grant] = grants
  if (
    grant === undefined ||
    grants.some(
      (candidate) =>
        candidate.connectorId !== grant.connectorId ||
        (candidate.ownershipGeneration ?? 1) !==
          (grant.ownershipGeneration ?? 1),
    )
  )
    return yield* new AuthenticationError({ reason: "forbidden" })
  return {
    workspaceId: grant.workspaceId,
    connectorId: grant.connectorId,
    ownershipGeneration: grant.ownershipGeneration ?? 1,
  }
})

export const requireClientCapability = Effect.fn(
  "ClientAccess.requireCapability",
)(function* (request: Request, capability: ClientCapability) {
  const principal = yield* authenticateClient(request)
  if (principal === undefined) {
    return yield* new AuthenticationError({ reason: "unauthenticated" })
  }
  yield* requireCapability(principal, capability)
  return principal
})
