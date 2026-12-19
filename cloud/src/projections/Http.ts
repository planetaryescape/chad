import { Effect, Schema } from "effect"
import { Authentication, AuthenticationError } from "../auth/Authentication.ts"
import { credentialsFromRequest } from "../auth/Http.ts"
import { Activity } from "./Activity.ts"
import * as M from "./ActivityModel.ts"
import * as P from "../execution/Protocol.ts"

const Query = Schema.Struct({
  limit: Schema.NumberFromString.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 1, maximum: 100 }),
  ),
  before: Schema.optionalKey(Schema.fromJsonString(M.Cursor)),
})

const json = (value: unknown, status = 200, allow?: string) =>
  Response.json(value, {
    status,
    headers: {
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      ...(allow === undefined ? {} : { allow }),
    },
  })

const failure = (reason: string, status: number) =>
  json({ error: { reason } }, status)

const queryOf = Effect.fnUntraced(function* (url: URL) {
  if (url.search.length > 8192) {
    return yield* new M.ActivityUnavailable({ reason: "invalid_input" })
  }
  const input: Record<string, string> = {}
  for (const [key, value] of url.searchParams) {
    if ((key !== "limit" && key !== "before") || Object.hasOwn(input, key)) {
      return yield* new M.ActivityUnavailable({ reason: "invalid_input" })
    }
    input[key] = value
  }
  return yield* Schema.decodeUnknownEffect(Query, {
    onExcessProperty: "error",
  })({ ...input, limit: input["limit"] ?? "20" }).pipe(
    Effect.mapError(
      () => new M.ActivityUnavailable({ reason: "invalid_input" }),
    ),
  )
})

export const makeProjectionHandler = Effect.gen(function* () {
  const auth = yield* Authentication
  const activity = yield* Activity
  return Effect.fnUntraced(
    function* (request: Request) {
      const url = yield* Effect.try({
        try: () => new URL(request.url),
        catch: () => new M.ActivityUnavailable({ reason: "invalid_input" }),
      })
      if (
        url.pathname !== "/api/activity" &&
        url.pathname !== "/api/activity/machine"
      )
        return undefined
      if (url.pathname === "/api/activity/machine") {
        const principal = yield* auth.machine(
          yield* credentialsFromRequest(request),
        )
        if (principal._tag !== "Machine")
          return yield* new AuthenticationError({ reason: "forbidden" })
        if (request.method !== "GET")
          return json({ error: { reason: "method_not_allowed" } }, 405, "GET")
        const machineId = yield* Schema.decodeEffect(P.MachineId)(
          principal.machineId,
        ).pipe(
          Effect.mapError(
            () => new AuthenticationError({ reason: "forbidden" }),
          ),
        )
        const query = yield* queryOf(url)
        return yield* activity.recentForMachine(machineId, query).pipe(
          Effect.map((page) => json(page)),
          Effect.catchTag("ActivityUnavailable", (error) =>
            Effect.succeed(
              failure(
                error.reason,
                error.reason === "invalid_input" ? 400 : 503,
              ),
            ),
          ),
        )
      }
      const principal = yield* auth.dashboard(
        yield* credentialsFromRequest(request),
      )
      if (principal._tag === "Machine") {
        return yield* new AuthenticationError({ reason: "forbidden" })
      }
      if (request.method !== "GET") {
        return json({ error: { reason: "method_not_allowed" } }, 405, "GET")
      }
      const query = yield* queryOf(url)
      return json(yield* activity.recent(query))
    },
    Effect.catchTags({
      AuthenticationError: (error) => {
        if (error.reason === "unauthenticated")
          return Effect.succeed(failure("unauthenticated", 401))
        if (error.reason === "forbidden")
          return Effect.succeed(failure("forbidden", 403))
        return Effect.succeed(failure("unavailable", 503))
      },
      ActivityUnavailable: (error) =>
        Effect.succeed(
          error.reason === "invalid_input"
            ? failure("invalid_input", 400)
            : failure("unavailable", 503),
        ),
    }),
  )
})
