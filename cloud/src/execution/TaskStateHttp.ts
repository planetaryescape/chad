import { Effect, Schema } from "effect"
import { Authentication, AuthenticationError } from "../auth/Authentication.ts"
import { credentialsFromRequest } from "../auth/Http.ts"
import { jsonInput } from "../http/Input.ts"
import * as P from "./Protocol.ts"
import { TaskState, UpdateTasks } from "./TaskState.ts"

export const makeTaskStateHandler = Effect.gen(function* () {
  const auth = yield* Authentication
  const tasks = yield* TaskState
  return Effect.fn("TaskStateHttp.handle")(function* (request: Request) {
    if (new URL(request.url).pathname !== "/api/execution/tasks")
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
      return Response.json(
        yield* tasks.update(
          machineId,
          yield* jsonInput(request, UpdateTasks, 512 * 1024),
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
        else if (error.reason === "NotFound") status = 404
        else if (error.reason === "body_too_large") status = 413
        else if (error.reason === "unsupported_media_type") status = 415
        else if (
          error._tag === "ExecutionStorageError" ||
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
