import { Effect, Redacted, Schema } from "effect"
import { MachineId } from "../execution/Protocol.ts"
import { AuthenticationError, type Credentials } from "./Authentication.ts"

export const credentialsFromRequest = Effect.fnUntraced(function* (
  request: Request,
) {
  const authorization = request.headers.get("authorization")
  const machineId = request.headers.get("x-chad-machine-id") ?? undefined
  if (
    authorization !== null &&
    (!authorization.startsWith("Bearer ") ||
      authorization.length <= 7 ||
      authorization.length > 8192)
  ) {
    return yield* new AuthenticationError({ reason: "unauthenticated" })
  }
  if (machineId !== undefined && !Schema.is(MachineId)(machineId)) {
    return yield* new AuthenticationError({ reason: "unauthenticated" })
  }
  const access = request.headers.get("cf-access-jwt-assertion")
  if (access !== null && access.length > 16384) {
    return yield* new AuthenticationError({ reason: "unauthenticated" })
  }
  return {
    bearer:
      authorization === null
        ? undefined
        : Redacted.make(authorization.slice(7)),
    access: access === null ? undefined : Redacted.make(access),
    machineId,
  } satisfies Credentials
})

export const sameOriginMutation = (
  request: Request,
  allowedOrigins: ReadonlyArray<string>,
) => {
  if (request.method === "GET" || request.method === "HEAD") return true
  const origin = request.headers.get("origin")
  return origin !== null && allowedOrigins.includes(origin)
}
