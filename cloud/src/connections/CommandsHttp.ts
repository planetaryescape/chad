import { Effect, Schema } from "effect"
import { Authentication, AuthenticationError } from "../auth/Authentication.ts"
import {
  authenticateClientCredentials,
  requireConnectorOwner,
} from "../auth/ClientAccess.ts"
import { credentialsFromRequest } from "../auth/Http.ts"
import * as P from "../execution/Protocol.ts"
import { jsonInput } from "../http/Input.ts"
import {
  Authorize,
  Claim,
  ClaimReset,
  Commands,
  ContinueSecret,
  MachineReset,
  ResetList,
  Target,
} from "./Commands.ts"

export const makeCommandsHandler = Effect.gen(function* () {
  const auth = yield* Authentication
  const commands = yield* Commands
  return Effect.fn("ConnectionCommandsHttp.handle")(function* (
    request: Request,
  ) {
    const path = new URL(request.url).pathname
    if (
      path !== "/api/connections/commands/claim" &&
      path !== "/api/connections/commands/authorize" &&
      path !== "/api/connections/current" &&
      path !== "/api/connections/commands/continue-secret" &&
      path !== "/api/connections/commands/claim-reset" &&
      path !== "/api/execution/resets/list" &&
      path !== "/api/execution/resets/peek" &&
      path !== "/api/execution/resets/claim"
    )
      return undefined
    return yield* Effect.gen(function* () {
      const credentials = yield* credentialsFromRequest(request)
      const client = yield* authenticateClientCredentials(credentials)
      if (
        client !== undefined &&
        path !== "/api/connections/commands/claim" &&
        path !== "/api/connections/current"
      )
        return yield* new AuthenticationError({ reason: "forbidden" })
      if (request.method !== "POST")
        return Response.json(
          { error: { reason: "method_not_allowed" } },
          { status: 405 },
        )
      if (client !== undefined) {
        if (path === "/api/connections/commands/claim") {
          const input = yield* jsonInput(request, Claim, 16 * 1024)
          return Response.json(
            yield* commands.claim(
              yield* requireConnectorOwner(client, input),
              input,
            ),
          )
        }
        const input = yield* jsonInput(request, Target, 16 * 1024)
        return Response.json(
          yield* commands.current(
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
      if (path === "/api/connections/commands/authorize") {
        yield* commands.authorize(
          machineId,
          yield* jsonInput(request, Authorize, 16 * 1024),
        )
        return Response.json({ authorized: true })
      }
      if (path === "/api/connections/commands/claim") {
        const input = yield* jsonInput(request, Claim, 16 * 1024)
        return Response.json(
          yield* commands.claim(
            { workspaceId: input.workspaceId, connectorId: machineId },
            input,
          ),
        )
      }
      if (path === "/api/execution/resets/list")
        return Response.json(
          yield* commands.listResets(
            machineId,
            yield* jsonInput(request, ResetList, 16 * 1024),
          ),
        )
      if (path === "/api/execution/resets/peek")
        return Response.json(
          yield* commands.peekReset(
            machineId,
            yield* jsonInput(request, MachineReset, 16 * 1024),
          ),
        )
      if (path === "/api/execution/resets/claim")
        return Response.json(
          yield* commands.claimMachineReset(
            machineId,
            yield* jsonInput(request, MachineReset, 16 * 1024),
          ),
        )
      if (path === "/api/connections/current") {
        const input = yield* jsonInput(request, Target, 16 * 1024)
        return Response.json(
          yield* commands.current(
            { workspaceId: input.workspaceId, connectorId: machineId },
            input,
          ),
        )
      }
      if (path === "/api/connections/commands/claim-reset")
        return Response.json(
          yield* commands.claimReset(
            machineId,
            yield* jsonInput(request, ClaimReset, 16 * 1024),
          ),
        )
      return Response.json(
        yield* commands.continueSecret(
          machineId,
          yield* jsonInput(request, ContinueSecret, 16 * 1024),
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
        else if (error.reason === "not_found" || error.reason === "NotFound")
          status = 404
        else if (error.reason === "body_too_large") status = 413
        else if (error.reason === "unsupported_media_type") status = 415
        else if (
          error._tag === "ExecutionStorageError" ||
          error.reason === "storage" ||
          error.reason === "corrupt_store"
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
