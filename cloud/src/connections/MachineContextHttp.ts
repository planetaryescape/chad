import { Effect, Match } from "effect"
import { Authentication, AuthenticationError } from "../auth/Authentication.ts"
import { credentialsFromRequest } from "../auth/Http.ts"
import { jsonInput } from "../http/Input.ts"
import * as M from "../persistence/Model.ts"
import { MachineId } from "../execution/Protocol.ts"
import { MachineContext, Read } from "./MachineContext.ts"

const json = (value: unknown, status = 200) =>
  Response.json(value, {
    status,
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  })

/** Machine credential authentication precedes all metadata reads. */
export const makeMachineContextHandler = Effect.gen(function* () {
  const auth = yield* Authentication
  const context = yield* MachineContext
  return Effect.fn("MachineContextHttp.handle")(function* (request: Request) {
    if (new URL(request.url).pathname !== "/api/connections/machine-context")
      return undefined
    return yield* Effect.gen(function* () {
      const principal = yield* auth.machine(
        yield* credentialsFromRequest(request),
      )
      if (principal._tag !== "Machine")
        return yield* new AuthenticationError({ reason: "forbidden" })
      if (request.method !== "POST")
        return json({ error: { reason: "method_not_allowed" } }, 405)
      const machineId = yield* M.decode(MachineId, principal.machineId)
      const input = yield* jsonInput(request, Read, 16 * 1024)
      return json(yield* context.read(machineId, input))
    }).pipe(
      Effect.catch((error) => {
        const status = Match.value(error.reason).pipe(
          Match.when("unauthenticated", () => 401),
          Match.when("forbidden", () => 403),
          Match.when("invalid_input", () => 400),
          Match.when("body_too_large", () => 413),
          Match.when("unsupported_media_type", () => 415),
          Match.whenOr(
            "unavailable",
            "invalid_configuration",
            "corrupt_store",
            "storage",
            "conflict",
            "not_found",
            () => 503,
          ),
          Match.exhaustive,
        )
        return Effect.succeed(
          json(
            {
              error: { reason: status === 503 ? "unavailable" : error.reason },
            },
            status,
          ),
        )
      }),
    )
  })
})
