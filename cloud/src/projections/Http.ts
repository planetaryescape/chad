import { Effect, Schema } from "effect"
import { Authentication, AuthenticationError } from "../auth/Authentication.ts"
import { credentialsFromRequest } from "../auth/Http.ts"
import { Activity } from "./Activity.ts"
import * as M from "./ActivityModel.ts"
import { HostProjection } from "./Host.ts"
import {
  List as SentryList,
  SentryProjection,
  SentryProjectionError,
} from "./Sentry.ts"
import * as P from "../execution/Protocol.ts"

const ActivityQuery = Schema.Struct({
  limit: Schema.NumberFromString.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 1, maximum: 100 }),
  ),
  before: Schema.optionalKey(Schema.fromJsonString(M.Cursor)),
})

const SentryQuery = Schema.Struct({
  limit: Schema.NumberFromString.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 1, maximum: 100 }),
  ),
  after: SentryList.fields.after,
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

const activityQueryOf = Effect.fnUntraced(function* (url: URL) {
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
  return yield* Schema.decodeUnknownEffect(ActivityQuery, {
    onExcessProperty: "error",
  })({ ...input, limit: input["limit"] ?? "20" }).pipe(
    Effect.mapError(
      () => new M.ActivityUnavailable({ reason: "invalid_input" }),
    ),
  )
})

const sentryQueryOf = Effect.fnUntraced(function* (url: URL) {
  if (url.search.length > 8192) {
    return yield* new SentryProjectionError({ reason: "invalid_input" })
  }
  const input: Record<string, string> = {}
  for (const [key, value] of url.searchParams) {
    if ((key !== "limit" && key !== "after") || Object.hasOwn(input, key)) {
      return yield* new SentryProjectionError({ reason: "invalid_input" })
    }
    input[key] = value
  }
  return yield* Schema.decodeUnknownEffect(SentryQuery, {
    onExcessProperty: "error",
  })({ ...input, limit: input["limit"] ?? "20" }).pipe(
    Effect.mapError(
      () => new SentryProjectionError({ reason: "invalid_input" }),
    ),
  )
})

export const makeProjectionHandler = Effect.gen(function* () {
  const auth = yield* Authentication
  const activity = yield* Activity
  const sentry = yield* Effect.serviceOption(SentryProjection)
  const host = yield* Effect.serviceOption(HostProjection)
  return Effect.fnUntraced(
    function* (request: Request) {
      const url = yield* Effect.try({
        try: () => new URL(request.url),
        catch: () => new M.ActivityUnavailable({ reason: "invalid_input" }),
      })
      if (
        url.pathname !== "/api/activity" &&
        url.pathname !== "/api/activity/machine" &&
        url.pathname !== "/api/sentry" &&
        url.pathname !== "/api/host"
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
        const query = yield* activityQueryOf(url)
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
      if (url.pathname === "/api/activity") {
        const query = yield* activityQueryOf(url)
        return json(yield* activity.recent(query))
      }
      if (url.pathname === "/api/sentry") {
        if (sentry._tag === "None") return failure("not_configured", 503)
        const query = yield* sentryQueryOf(url)
        return json(yield* sentry.value.list(query))
      }
      if (host._tag === "None") return failure("not_configured", 503)
      return json(yield* host.value.latest)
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
          failure(
            error.reason === "invalid_input" ? "invalid_input" : "unavailable",
            error.reason === "invalid_input" ? 400 : 503,
          ),
        ),
      SentryProjectionError: (error) =>
        Effect.succeed(
          failure(error.reason, error.reason === "invalid_input" ? 400 : 503),
        ),
      HostProjectionError: (error) =>
        Effect.succeed(failure(error.reason, 503)),
    }),
  )
})
