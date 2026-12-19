import { Effect, Schema } from "effect"
import { Authentication, AuthenticationError } from "../auth/Authentication.ts"
import { credentialsFromRequest } from "../auth/Http.ts"
import { MachineId } from "../execution/Protocol.ts"
import { InputError, jsonInput } from "../http/Input.ts"
import * as M from "./Model.ts"
import { Admin } from "./Service.ts"

const json = (value: unknown, status = 200) =>
  Response.json(value, {
    status,
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  })
const failure = (reason: string, status: number) =>
  json({ error: { reason } }, status)
const respond = (error: M.AdminError | AuthenticationError | InputError) => {
  switch (error.reason) {
    case "unauthenticated":
      return failure(error.reason, 401)
    case "forbidden":
      return failure(error.reason, 403)
    case "invalid_input":
      return failure(error.reason, 400)
    case "not_found":
      return failure(error.reason, 404)
    case "conflict":
    case "workspace_required":
      return failure(error.reason, 409)
    case "operator_required":
      return failure(error.reason, 409)
    case "body_too_large":
      return failure(error.reason, 413)
    case "unsupported_media_type":
      return failure(error.reason, 415)
    default:
      return failure("unavailable", 503)
  }
}

export const makeAdminHandler = Effect.fnUntraced(function* (options: {
  readonly allowedOrigins: ReadonlyArray<string>
}) {
  const auth = yield* Authentication
  const admin = yield* Admin
  const handle = Effect.fnUntraced(function* (request: Request) {
    const path = new URL(request.url).pathname
    if (!path.startsWith("/api/admin/machine/")) return undefined
    const principal = yield* auth.machine(
      yield* credentialsFromRequest(request),
    )
    if (principal._tag !== "Machine")
      return yield* new AuthenticationError({ reason: "forbidden" })
    const machineId = yield* Schema.decodeUnknownEffect(MachineId)(
      principal.machineId,
    ).pipe(
      Effect.mapError(() => new AuthenticationError({ reason: "forbidden" })),
    )
    const origin = request.headers.get("origin")
    if (origin !== null && !options.allowedOrigins.includes(origin))
      return yield* new AuthenticationError({ reason: "forbidden" })
    if (request.method !== "POST") return failure("method_not_allowed", 405)
    switch (path) {
      case "/api/admin/machine/status":
        return json(
          yield* admin.status(
            machineId,
            yield* jsonInput(request, M.StatusInput, 4096),
          ),
        )
      case "/api/admin/machine/drop-plugin":
        return json(
          yield* admin.dropPlugin(
            machineId,
            yield* jsonInput(request, M.PluginInput, 4096),
          ),
        )
      case "/api/admin/machine/purge-timers":
        return json(
          yield* admin.purgeTimers(
            machineId,
            yield* jsonInput(request, M.PluginInput, 4096),
          ),
        )
      case "/api/admin/machine/forget-connection":
        yield* admin.forgetConnection(
          machineId,
          yield* jsonInput(request, M.ForgetInput, 4096),
        )
        return json(null)
      default:
        return failure("not_found", 404)
    }
  })
  return (request: Request) =>
    handle(request).pipe(
      Effect.catch((error) => Effect.succeed(respond(error))),
    )
})
