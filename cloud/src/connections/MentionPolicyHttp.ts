import { Effect, Schema } from "effect"
import { Authentication, AuthenticationError } from "../auth/Authentication.ts"
import {
  authenticateClientCredentials,
  requireConnectorOwner,
} from "../auth/ClientAccess.ts"
import { credentialsFromRequest } from "../auth/Http.ts"
import * as P from "../execution/Protocol.ts"
import { jsonInput } from "../http/Input.ts"
import { Authorize } from "./Commands.ts"
import { Initialize, MentionPolicy, Read } from "./MentionPolicy.ts"

export const makeMentionPolicyHandler = Effect.gen(function* () {
  const auth = yield* Authentication
  const policy = yield* MentionPolicy
  return Effect.fn("MentionPolicyHttp.handle")(function* (request: Request) {
    const path = new URL(request.url).pathname
    if (
      path !== "/api/connections/mentions/initialize" &&
      path !== "/api/connections/mentions/read" &&
      path !== "/api/connections/commands/mention"
    )
      return undefined
    return yield* Effect.gen(function* () {
      const credentials = yield* credentialsFromRequest(request)
      const client = yield* authenticateClientCredentials(credentials)
      if (request.method !== "POST")
        return Response.json(
          { error: { reason: "method_not_allowed" } },
          { status: 405 },
        )
      if (path === "/api/connections/commands/mention") {
        if (client !== undefined)
          return yield* new AuthenticationError({ reason: "forbidden" })
        const principal = yield* auth.machine(credentials)
        if (principal._tag !== "Machine")
          return yield* new AuthenticationError({ reason: "forbidden" })
        const machineId = yield* Schema.decodeUnknownEffect(P.MachineId)(
          principal.machineId,
        ).pipe(
          Effect.mapError(
            () => new AuthenticationError({ reason: "forbidden" }),
          ),
        )
        return Response.json(
          yield* policy.command(
            machineId,
            yield* jsonInput(request, Authorize, 16 * 1024),
          ),
        )
      }
      const input =
        path === "/api/connections/mentions/initialize"
          ? yield* jsonInput(request, Initialize, 128 * 1024)
          : yield* jsonInput(request, Read, 16 * 1024)
      let owner
      if (client !== undefined)
        owner = yield* requireConnectorOwner(client, input)
      else {
        const principal = yield* auth.machine(credentials)
        if (principal._tag !== "Machine")
          return yield* new AuthenticationError({ reason: "forbidden" })
        owner = {
          workspaceId: input.workspaceId,
          connectorId: principal.machineId,
        }
      }
      if ("channels" in input)
        return Response.json(yield* policy.initialize(owner, input))
      return Response.json(yield* policy.read(owner, input))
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
