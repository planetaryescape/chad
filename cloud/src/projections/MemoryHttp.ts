import { Effect, Match } from "effect"
import { Authentication, AuthenticationError } from "../auth/Authentication.ts"
import { credentialsFromRequest, sameOriginMutation } from "../auth/Http.ts"
import { InputError, jsonInput } from "../http/Input.ts"
import { MemoryProjection } from "./Memory.ts"
import * as M from "./MemoryModel.ts"

const maxBodyBytes = 32 * 1024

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

const failure = (reason: string, status: number, allow?: string) =>
  json({ error: { reason } }, status, allow)

const respondMemoryError = (error: M.MemoryProjectionError) =>
  Match.value(error.reason).pipe(
    Match.when("not_configured", () => failure("not_configured", 503)),
    Match.when("unavailable", () => failure("unavailable", 503)),
    Match.when("capacity", () => failure("capacity", 503)),
    Match.when("invalid_input", () => failure("invalid_input", 400)),
    Match.when("not_found", () => failure("not_found", 404)),
    Match.when("conflict", () => failure("conflict", 409)),
    Match.exhaustive,
  )

const respondInputError = (error: InputError) =>
  Match.value(error.reason).pipe(
    Match.when("invalid_input", () => failure("invalid_input", 400)),
    Match.when("body_too_large", () => failure("body_too_large", 413)),
    Match.when("unsupported_media_type", () =>
      failure("unsupported_media_type", 415),
    ),
    Match.exhaustive,
  )

const respondAuthError = (error: AuthenticationError) =>
  Match.value(error.reason).pipe(
    Match.when("unauthenticated", () => failure("unauthenticated", 401)),
    Match.when("forbidden", () => failure("forbidden", 403)),
    Match.whenOr("unavailable", "invalid_configuration", () =>
      failure("unavailable", 503),
    ),
    Match.exhaustive,
  )

export const makeMemoryHandler = Effect.fnUntraced(function* (options: {
  readonly allowedOrigins: ReadonlyArray<string>
}) {
  const auth = yield* Authentication
  const memory = yield* Effect.serviceOption(MemoryProjection)

  return Effect.fnUntraced(
    function* (request: Request) {
      const url = yield* Effect.try({
        try: () => new URL(request.url),
        catch: () => new InputError({ reason: "invalid_input" }),
      })
      const path = url.pathname
      if (
        path !== "/api/memory" &&
        path !== "/api/memory/add" &&
        path !== "/api/memory/action" &&
        path !== "/api/memory/notes/sync" &&
        path !== "/api/memory/notes/unsync"
      ) {
        return undefined
      }

      const credentials = yield* credentialsFromRequest(request)
      if (credentials.machineId !== undefined) {
        yield* auth.machine(credentials)
        return yield* new AuthenticationError({ reason: "forbidden" })
      }
      const principal = yield* auth.dashboard(credentials)
      if (principal._tag === "Machine") {
        return yield* new AuthenticationError({ reason: "forbidden" })
      }
      if (
        principal._tag === "Dashboard" &&
        !sameOriginMutation(request, options.allowedOrigins)
      ) {
        return yield* new AuthenticationError({ reason: "forbidden" })
      }

      if (path === "/api/memory") {
        if (request.method !== "GET") {
          return failure("method_not_allowed", 405, "GET")
        }
        if (memory._tag === "None") return failure("not_configured", 503)
        return json(yield* memory.value.snapshot)
      }

      if (request.method !== "POST") {
        return failure("method_not_allowed", 405, "POST")
      }
      if (memory._tag === "None") return failure("not_configured", 503)

      switch (path) {
        case "/api/memory/add": {
          const input = yield* jsonInput(
            request,
            M.AddMemoryInput,
            maxBodyBytes,
          )
          return json(yield* memory.value.addMemory(input), 202)
        }
        case "/api/memory/action": {
          const input = yield* jsonInput(
            request,
            M.MemoryActionInput,
            maxBodyBytes,
          )
          return json(yield* memory.value.memoryAction(input), 202)
        }
        case "/api/memory/notes/sync": {
          const input = yield* jsonInput(
            request,
            M.NoteTargetInput,
            maxBodyBytes,
          )
          return json(yield* memory.value.syncNote(input), 202)
        }
        case "/api/memory/notes/unsync": {
          const input = yield* jsonInput(
            request,
            M.NoteTargetInput,
            maxBodyBytes,
          )
          return json(yield* memory.value.unsyncNote(input), 202)
        }
      }
    },
    Effect.catchTags({
      AuthenticationError: (error) => Effect.succeed(respondAuthError(error)),
      InputError: (error) => Effect.succeed(respondInputError(error)),
      MemoryProjectionError: (error) =>
        Effect.succeed(respondMemoryError(error)),
    }),
  )
})
