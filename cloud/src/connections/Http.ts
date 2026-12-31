import { Effect, Schema } from "effect"
import { Authentication, AuthenticationError } from "../auth/Authentication.ts"
import {
  authenticateClient,
  authenticateClientCredentials,
  requireCapability,
  requireConnectorOwner,
} from "../auth/ClientAccess.ts"
import type { ClientPrincipal } from "../auth/ClientCredentials.ts"
import { credentialsFromRequest } from "../auth/Http.ts"
import { WorkerPairing } from "../auth/WorkerPairing.ts"
import * as P from "../execution/Protocol.ts"
import { jsonInput } from "../http/Input.ts"
import { Connections } from "./Connections.ts"
import * as C from "./Model.ts"

export const makeConnectionsHandler = Effect.gen(function* () {
  const auth = yield* Authentication
  const connections = yield* Connections
  const pairing = yield* WorkerPairing
  return Effect.fn("ConnectionsHttp.handle")(function* (request: Request) {
    const path = new URL(request.url).pathname
    if (
      path !== "/api/connections/configure" &&
      path !== "/api/connections/transfer" &&
      path !== "/api/connections/policy" &&
      path !== "/api/connections/ingest"
    )
      return undefined
    return yield* Effect.gen(function* () {
      const credentials = yield* credentialsFromRequest(request)
      if (request.method !== "POST")
        return Response.json(
          { error: { reason: "method_not_allowed" } },
          { status: 405 },
        )
      if (path === "/api/connections/transfer") {
        yield* auth.owner(credentials)
        return Response.json(
          yield* connections.transfer(
            yield* jsonInput(request, C.Transfer, 16 * 1024),
          ),
        )
      }
      if (path === "/api/connections/configure") {
        let client: ClientPrincipal | undefined
        if (credentials.clientId !== undefined) {
          client = yield* authenticateClient(request)
          if (client === undefined)
            return yield* new AuthenticationError({
              reason: "unauthenticated",
            })
        } else {
          yield* auth.owner(credentials)
        }
        const input = yield* jsonInput(request, C.Configure, 128 * 1024)
        if (client !== undefined) {
          const connectorId = yield* Schema.decodeUnknownEffect(P.MachineId)(
            input.connectorId,
          ).pipe(
            Effect.mapError(
              () => new AuthenticationError({ reason: "forbidden" }),
            ),
          )
          yield* requireCapability(client, {
            _tag: "Admin",
            machineId: connectorId,
          })
          if (input.targetMachineId != null)
            yield* requireCapability(client, {
              _tag: "Admin",
              machineId: input.targetMachineId,
            })
          for (const machineId of input.producerMachineIds ?? [])
            yield* requireCapability(client, { _tag: "Admin", machineId })
        }
        return Response.json(yield* connections.configure(input))
      }
      const client = yield* authenticateClientCredentials(credentials)
      if (path === "/api/connections/policy") {
        if (client === undefined)
          return yield* new AuthenticationError({ reason: "forbidden" })
        const input = yield* jsonInput(request, C.Address, 16 * 1024)
        const owner = yield* requireConnectorOwner(client, input)
        const policy = yield* connections.policy({
          ...owner,
          connectionId: input.connectionId,
        })
        yield* pairing.contact(client.clientId, owner.connectorId)
        return Response.json(policy)
      }
      if (client !== undefined) {
        const input = yield* jsonInput(request, C.Incoming, 128 * 1024)
        return Response.json(
          yield* connections.ingest(
            yield* requireConnectorOwner(client, input),
            input,
          ),
        )
      }
      const principal = yield* auth.machine(credentials)
      if (principal._tag !== "Machine")
        return yield* new AuthenticationError({ reason: "forbidden" })
      const machineId = yield* Schema.decodeUnknownEffect(P.MachineId)(
        principal.machineId,
      ).pipe(
        Effect.mapError(() => new AuthenticationError({ reason: "forbidden" })),
      )
      const input = yield* jsonInput(request, C.Incoming, 128 * 1024)
      return Response.json(
        yield* connections.ingest(
          { workspaceId: input.workspaceId, connectorId: machineId },
          input,
        ),
      )
    }).pipe(
      Effect.catch((error) => {
        let status = 409
        if (
          error.reason === "forbidden" ||
          error.reason === "Forbidden" ||
          error.reason === "WrongMachine"
        )
          status = 403
        else if (error.reason === "unauthenticated") status = 401
        else if (
          error.reason === "invalid_input" ||
          error.reason === "InvalidInput"
        )
          status = 400
        else if (error.reason === "body_too_large") status = 413
        else if (error.reason === "unsupported_media_type") status = 415
        else if (error.reason === "not_found" || error.reason === "NotFound")
          status = 404
        else if (
          error._tag === "ExecutionStorageError" ||
          error.reason === "storage" ||
          error.reason === "corrupt_store" ||
          error.reason === "unavailable" ||
          error.reason === "invalid_configuration"
        )
          status = 503
        return Effect.succeed(
          Response.json(
            {
              error: { reason: status === 503 ? "unavailable" : error.reason },
            },
            { status },
          ),
        )
      }),
      Effect.map((response) => {
        response.headers.set("cache-control", "no-store")
        return response
      }),
    )
  })
})
