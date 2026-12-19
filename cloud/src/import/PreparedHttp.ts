import { Effect, Schema } from "effect"
import { Authentication, AuthenticationError } from "../auth/Authentication.ts"
import { credentialsFromRequest } from "../auth/Http.ts"
import { InputError, jsonInput } from "../http/Input.ts"
import { ImportInvalid } from "./Envelope.ts"
import { OperatorApproval } from "./Http.ts"
import { completeNativePagedImport, preparedProtocol } from "./Prepared.ts"
import { ImportAuthorization } from "./Writer.ts"

const Input = Schema.Struct({
  input: Schema.Unknown,
  approval: OperatorApproval,
})
const routes = [
  { path: "/api/import/prepared/begin", purpose: "stage" },
  { path: "/api/import/prepared/source", purpose: "stage" },
  { path: "/api/import/prepared/page", purpose: "stage" },
  { path: "/api/import/prepared/application", purpose: "stage" },
  { path: "/api/import/prepared/verify", purpose: "activate" },
  { path: "/api/import/prepared/apply", purpose: "activate" },
  { path: "/api/import/prepared/complete", purpose: "activate" },
]
const response = (body: unknown, status = 200) =>
  Response.json(body, {
    status,
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  })
const failure = (error: AuthenticationError | InputError | ImportInvalid) => {
  if (error._tag === "AuthenticationError") {
    if (error.reason === "forbidden")
      return response({ error: { reason: error.reason } }, 403)
    if (error.reason === "unauthenticated")
      return response({ error: { reason: error.reason } }, 401)
    return response({ error: { reason: error.reason } }, 503)
  }
  if (error._tag === "InputError") {
    if (error.reason === "body_too_large")
      return response({ error: { reason: error.reason } }, 413)
    if (error.reason === "unsupported_media_type")
      return response({ error: { reason: error.reason } }, 415)
    return response({ error: { reason: error.reason } }, 400)
  }
  const body = {
    error: {
      reason: error.reason,
      ...(error.unsupportedTables === undefined
        ? {}
        : { unsupportedTables: error.unsupportedTables }),
      ...(error.unclassifiedTables === undefined
        ? {}
        : { unclassifiedTables: error.unclassifiedTables }),
    },
  }
  if (error.reason === "Authorization") return response(body, 403)
  if (error.reason === "Limit") return response(body, 413)
  if (error.reason === "Target" && error.unsupportedTables === undefined)
    return response(body, 503)
  if (
    [
      "Conflict",
      "Blocked",
      "Target",
      "Classification",
      "DestinationBusy",
    ].includes(error.reason)
  )
    return response(body, 409)
  return response(body, 400)
}
const dispatch = Effect.fnUntraced(function* (path: string, input: unknown) {
  switch (path) {
    case "/api/import/prepared/begin":
      return yield* preparedProtocol.begin(input)
    case "/api/import/prepared/source":
      return yield* preparedProtocol.putSource(input)
    case "/api/import/prepared/page":
      return yield* preparedProtocol.putPage(input)
    case "/api/import/prepared/application":
      return yield* preparedProtocol.putApplication(input)
    case "/api/import/prepared/verify":
      return yield* preparedProtocol.verifySource(input)
    case "/api/import/prepared/apply":
      return yield* preparedProtocol.applyPage(input)
    case "/api/import/prepared/complete":
      return yield* completeNativePagedImport(input)
    default:
      return yield* new ImportInvalid({ reason: "Envelope" })
  }
})

export const makePreparedImportHandler = Effect.fnUntraced(function* (options: {
  readonly allowedOrigins: ReadonlyArray<string>
}) {
  const auth = yield* Authentication
  return (request: Request) =>
    Effect.gen(function* () {
      const path = new URL(request.url).pathname
      const route = routes.find((entry) => entry.path === path)
      if (route === undefined) return undefined
      const credentials = yield* credentialsFromRequest(request)
      if (credentials.machineId !== undefined)
        return yield* new AuthenticationError({ reason: "forbidden" })
      const principal = yield* auth.owner(credentials)
      if (principal._tag !== "Owner")
        return yield* new AuthenticationError({ reason: "forbidden" })
      const origin = request.headers.get("origin")
      if (origin !== null && !options.allowedOrigins.includes(origin))
        return yield* new AuthenticationError({ reason: "forbidden" })
      if (request.method !== "POST")
        return response({ error: { reason: "method_not_allowed" } }, 405)
      const input = yield* jsonInput(request, Input, 2 * 1024 * 1024)
      if (input.approval.purpose !== route.purpose)
        return yield* new ImportInvalid({ reason: "Authorization" })
      const authorization = ImportAuthorization.of({
        authorize: (grant) => {
          if (
            grant.purpose !== route.purpose ||
            grant.purpose !== input.approval.purpose ||
            grant.workspaceId !== input.approval.workspaceId ||
            grant.importId !== input.approval.importId ||
            grant.sourceDigest !== input.approval.sourceDigest ||
            grant.planDigest !== input.approval.planDigest
          )
            return Effect.fail(new ImportInvalid({ reason: "Authorization" }))
          return Effect.void
        },
      })
      return response(
        yield* dispatch(path, input.input).pipe(
          Effect.provideService(ImportAuthorization, authorization),
        ),
      )
    }).pipe(Effect.catch((error) => Effect.succeed(failure(error))))
})
