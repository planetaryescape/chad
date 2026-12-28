import { Effect, Match, Option, Schema } from "effect"
import { Authentication, AuthenticationError } from "../auth/Authentication.ts"
import { authenticateClient, requireCapability } from "../auth/ClientAccess.ts"
import type { ClientPrincipal } from "../auth/ClientCredentials.ts"
import { credentialsFromRequest } from "../auth/Http.ts"
import { ExecutionError, ExecutionStorageError } from "../execution/Errors.ts"
import { MachineId } from "../execution/Protocol.ts"
import { Machines } from "../execution/Services.ts"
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

const authorizeTarget = (
  client: ClientPrincipal | undefined,
  machineId: MachineId,
) =>
  client === undefined
    ? Effect.void
    : requireCapability(client, { _tag: "Admin", machineId })

const adminError = (
  error: ExecutionError | ExecutionStorageError,
): M.AdminError =>
  Match.value(error).pipe(
    Match.withReturnType<M.AdminError>(),
    Match.when({ _tag: "ExecutionStorageError" }, (storage) =>
      Match.value(storage.reason).pipe(
        Match.withReturnType<M.AdminError>(),
        Match.when(
          "CorruptData",
          () => new M.AdminError({ reason: "corrupt_store" }),
        ),
        Match.when(
          "Unavailable",
          () => new M.AdminError({ reason: "unavailable" }),
        ),
        Match.exhaustive,
      ),
    ),
    Match.when({ _tag: "ExecutionError" }, (execution) =>
      Match.value(execution.reason).pipe(
        Match.withReturnType<M.AdminError>(),
        Match.when("NotFound", () => new M.AdminError({ reason: "not_found" })),
        Match.when(
          "Forbidden",
          () => new M.AdminError({ reason: "forbidden" }),
        ),
        Match.orElse(() => new M.AdminError({ reason: "unavailable" })),
      ),
    ),
    Match.exhaustive,
  )

export const makeAdminHandler = Effect.fnUntraced(function* (options: {
  readonly allowedOrigins: ReadonlyArray<string>
}) {
  const auth = yield* Authentication
  const admin = yield* Admin
  const machines = yield* Effect.serviceOption(Machines)
  const originAllowed = (request: Request) => {
    const origin = request.headers.get("origin")
    return origin === null || options.allowedOrigins.includes(origin)
  }
  const machineSelf = Effect.fnUntraced(function* (
    request: Request,
    path: string,
  ) {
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
    if (!originAllowed(request))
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
  const ownerOrAdmin = Effect.fnUntraced(function* (
    request: Request,
    path: string,
  ) {
    if (!originAllowed(request))
      return yield* new AuthenticationError({ reason: "forbidden" })
    const credentials = yield* credentialsFromRequest(request)
    let client: ClientPrincipal | undefined
    if (credentials.clientId !== undefined) {
      client = yield* authenticateClient(request)
      if (client === undefined)
        return yield* new AuthenticationError({ reason: "unauthenticated" })
    } else {
      const principal = yield* auth.owner(credentials)
      if (principal._tag !== "Owner")
        return yield* new AuthenticationError({ reason: "forbidden" })
    }
    if (request.method !== "POST") return failure("method_not_allowed", 405)
    switch (path) {
      case "/api/admin/machines/status": {
        const { machineId, ...status } = yield* jsonInput(
          request,
          M.MachineStatusInput,
          4096,
        )
        yield* authorizeTarget(client, machineId)
        return json(yield* admin.status(machineId, status))
      }
      case "/api/admin/machines/drop-plugin": {
        const { machineId, ...input } = yield* jsonInput(
          request,
          M.MachinePluginInput,
          4096,
        )
        yield* authorizeTarget(client, machineId)
        return json(yield* admin.dropPlugin(machineId, input))
      }
      case "/api/admin/machines/purge-timers": {
        const { machineId, ...input } = yield* jsonInput(
          request,
          M.MachinePluginInput,
          4096,
        )
        yield* authorizeTarget(client, machineId)
        return json(yield* admin.purgeTimers(machineId, input))
      }
      case "/api/admin/machines/forget-connection": {
        const { machineId, ...input } = yield* jsonInput(
          request,
          M.MachineForgetInput,
          4096,
        )
        yield* authorizeTarget(client, machineId)
        yield* admin.forgetConnection(machineId, input)
        return json(null)
      }
      case "/api/admin/machines/revoke": {
        const { machineId } = yield* jsonInput(
          request,
          M.MachineRevokeInput,
          4096,
        )
        yield* authorizeTarget(client, machineId)
        if (Option.isNone(machines)) {
          return yield* new M.AdminError({ reason: "unavailable" })
        }
        yield* machines.value
          .revoke(machineId)
          .pipe(Effect.mapError(adminError))
        return json(null)
      }
      default:
        return failure("not_found", 404)
    }
  })
  const handle = Effect.fnUntraced(function* (request: Request) {
    const path = new URL(request.url).pathname
    if (path.startsWith("/api/admin/machine/"))
      return yield* machineSelf(request, path)
    if (path.startsWith("/api/admin/machines/"))
      return yield* ownerOrAdmin(request, path)
    return undefined
  })
  return (request: Request) =>
    handle(request).pipe(
      Effect.catch((error) => Effect.succeed(respond(error))),
    )
})
