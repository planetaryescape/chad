import { Effect, Schema } from "effect"
import { Authentication, AuthenticationError } from "../auth/Authentication.ts"
import { credentialsFromRequest } from "../auth/Http.ts"
import * as P from "../execution/Protocol.ts"
import { jsonInput } from "../http/Input.ts"
import { errorResponse } from "../http/Routes.ts"
import { Admit, Operation, PluginTurns, Target } from "./PluginTurns.ts"

export const makePluginTurnsHandler = Effect.gen(function* () {
  const auth = yield* Authentication
  const turns = yield* PluginTurns
  return Effect.fn("PluginTurnsHttp.handle")(function* (request: Request) {
    const path = new URL(request.url).pathname
    if (
      path !== "/api/connections/resolve" &&
      path !== "/api/connections/turns/admit" &&
      path !== "/api/connections/turns/outcome"
    )
      return undefined
    return yield* Effect.gen(function* () {
      const principal = yield* auth.machine(
        yield* credentialsFromRequest(request),
      )
      if (principal._tag !== "Machine")
        return yield* new AuthenticationError({ reason: "forbidden" })
      const machineId = yield* Schema.decodeUnknownEffect(P.MachineId)(
        principal.machineId,
      ).pipe(
        Effect.mapError(() => new AuthenticationError({ reason: "forbidden" })),
      )
      if (request.method !== "POST")
        return Response.json(
          { error: { reason: "method_not_allowed" } },
          { status: 405 },
        )
      if (path === "/api/connections/resolve")
        return Response.json(
          yield* turns.resolve(machineId, yield* jsonInput(request, Target)),
        )
      if (path === "/api/connections/turns/admit")
        return Response.json(
          yield* turns.admit(machineId, yield* jsonInput(request, Admit)),
        )
      return Response.json(
        yield* turns.outcome(machineId, yield* jsonInput(request, Operation)),
      )
    }).pipe(
      Effect.catch((error) => Effect.succeed(errorResponse(error))),
      Effect.tap((response) =>
        Effect.sync(() => response.headers.set("cache-control", "no-store")),
      ),
    )
  })
})
