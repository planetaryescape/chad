import { Effect, Schema } from "effect"
import { Authentication, AuthenticationError } from "../auth/Authentication.ts"
import type { AccessPrincipal } from "../auth/ClientAccess.ts"
import { credentialsFromRequest } from "../auth/Http.ts"
import { BackgroundScope } from "../entities/TimerAuthority.ts"
import * as P from "../execution/Protocol.ts"
import { InputError, jsonInput } from "../http/Input.ts"
import * as C from "./Model.ts"
import { CronStore } from "./Store.ts"

const json = (value: unknown, status = 200) =>
  Response.json(value, {
    status,
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  })
type Failure = AuthenticationError | InputError | C.CronError
const respond = (error: Failure) => {
  switch (error.reason) {
    case "unauthenticated":
      return json({ error: { reason: error.reason } }, 401)
    case "forbidden":
      return json({ error: { reason: error.reason } }, 403)
    case "not_found":
      return json({ error: { reason: error.reason } }, 404)
    case "invalid_input":
      return json({ error: { reason: error.reason } }, 400)
    case "body_too_large":
      return json({ error: { reason: error.reason } }, 413)
    case "unsupported_media_type":
      return json({ error: { reason: error.reason } }, 415)
    case "conflict":
    case "busy":
    case "session_assignment_required":
      return json({ error: { reason: error.reason } }, 409)
    default:
      return json({ error: { reason: "unavailable" } }, 503)
  }
}
const parsedHeader = Effect.fnUntraced(function* <A>(
  request: Request,
  name: string,
  schema: Schema.ConstraintDecoder<A>,
) {
  const header = request.headers.get(name)
  if (header === null || new TextEncoder().encode(header).length > 4096)
    return yield* new AuthenticationError({ reason: "forbidden" })
  const value: unknown = yield* Effect.try({
    try: () => JSON.parse(header),
    catch: () => new AuthenticationError({ reason: "forbidden" }),
  })
  return yield* Schema.decodeUnknownEffect(schema, {
    onExcessProperty: "error",
  })(value).pipe(
    Effect.mapError(() => new AuthenticationError({ reason: "forbidden" })),
  )
})

export const makeCronHandler = <Requirements>(
  authorizeWorkspace: (
    request: Request,
  ) => Effect.Effect<AccessPrincipal, AuthenticationError, Requirements>,
) =>
  Effect.gen(function* () {
    const auth = yield* Authentication
    const store = yield* CronStore
    const permission = Effect.fn("CronHttp.permission")(function* (
      request: Request,
    ) {
      const credentials = yield* credentialsFromRequest(request)
      if (
        credentials.machineId !== undefined &&
        !request.headers.has("x-chad-execution")
      ) {
        const principal = yield* auth.machine(credentials)
        if (principal._tag !== "Machine")
          return yield* new AuthenticationError({ reason: "forbidden" })
        const scope = yield* parsedHeader(
          request,
          "x-chad-timer-scope",
          BackgroundScope,
        )
        if (scope.plugin !== "cron")
          return yield* new AuthenticationError({ reason: "forbidden" })
        const machineId = yield* Schema.decodeUnknownEffect(P.MachineId)(
          principal.machineId,
        ).pipe(
          Effect.mapError(
            () => new AuthenticationError({ reason: "forbidden" }),
          ),
        )
        const actor = C.Actor.make({ _tag: "Background", machineId })
        yield* store.authorize(actor)
        return { actor, workspaceId: scope.workspaceId }
      }
      const principal = yield* authorizeWorkspace(request)
      switch (principal._tag) {
        case "Owner":
        case "Dashboard":
          return { actor: C.Actor.make({ _tag: "Owner" }), workspaceId: null }
        case "Client":
          return yield* new AuthenticationError({ reason: "forbidden" })
        case "Machine": {
          const execution = yield* parsedHeader(
            request,
            "x-chad-execution",
            P.ExecutionRef,
          )
          const machineId = yield* Schema.decodeUnknownEffect(P.MachineId)(
            principal.machineId,
          ).pipe(
            Effect.mapError(
              () => new AuthenticationError({ reason: "forbidden" }),
            ),
          )
          const actor = C.Actor.make({
            _tag: "Interactive",
            machineId,
            execution,
          })
          yield* store.authorize(actor)
          return { actor, workspaceId: null }
        }
        default:
          return yield* new AuthenticationError({ reason: "forbidden" })
      }
    })
    const known = new Set([
      "get",
      "list",
      "save",
      "remove",
      "retarget",
      "assigned",
    ])
    return Effect.fn("CronHttp.handle")(function* (request: Request) {
      const path = new URL(request.url).pathname
      if (!path.startsWith("/api/cron/")) return undefined
      const operation = path.slice("/api/cron/".length)
      if (!known.has(operation)) return undefined
      return yield* Effect.gen(function* () {
        const grant = yield* permission(request)
        if (request.method !== "POST")
          return json({ error: { reason: "method_not_allowed" } }, 405)
        const command = Effect.fnUntraced(function* <
          A extends { readonly workspaceId: string },
        >(schema: Schema.ConstraintDecoder<A>) {
          const input = yield* jsonInput(request, schema, 128 * 1024)
          if (
            grant.workspaceId !== null &&
            grant.workspaceId !== input.workspaceId
          )
            return yield* new AuthenticationError({ reason: "forbidden" })
          return input
        })
        switch (operation) {
          case "get": {
            const input = yield* command(C.Address)
            const record = yield* store.get({
              workspaceId: input.workspaceId,
              name: input.name,
            })
            if (
              grant.actor._tag === "Background" &&
              record !== null &&
              record.targetMachineId !== grant.actor.machineId
            )
              return yield* new AuthenticationError({ reason: "forbidden" })
            return json(record)
          }
          case "list": {
            const input = yield* command(C.List)
            return json(
              yield* store.list({
                ...input,
                ...(grant.actor._tag === "Background"
                  ? { targetMachineId: grant.actor.machineId }
                  : {}),
              }),
            )
          }
          case "save":
            return json(yield* store.save(grant.actor, yield* command(C.Save)))
          case "remove":
            return json(
              yield* store.remove(grant.actor, yield* command(C.Remove)),
            )
          case "retarget": {
            if (grant.actor._tag !== "Owner")
              return yield* new AuthenticationError({ reason: "forbidden" })
            return json(
              yield* store.retarget(grant.actor, yield* command(C.Retarget)),
            )
          }
          case "assigned": {
            const input = yield* command(C.Assigned)
            const record = yield* store.get({
              workspaceId: input.workspaceId,
              name: input.name,
            })
            if (grant.actor._tag === "Owner")
              return json(
                record !== null &&
                  record.job !== null &&
                  record.job.id === input.jobId,
              )
            return json(
              yield* store.canRun({
                ...input,
                targetMachineId: grant.actor.machineId,
                requireEnabled: false,
              }),
            )
          }
        }
        return undefined
      }).pipe(Effect.catch((error) => Effect.succeed(respond(error))))
    })
  })
