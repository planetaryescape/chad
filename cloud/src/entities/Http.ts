import { Effect, Option, Schema } from "effect"
import { AuthenticationError } from "../auth/Authentication.ts"
import type { AccessPrincipal } from "../auth/ClientAccess.ts"
import { jsonInput } from "../http/Input.ts"
import {
  ForwardCancel,
  ForwardQueue,
  ForwardSave,
  List,
  TimerId,
} from "./DirectoryProtocol.ts"
import { PoolClients } from "./PoolClients.ts"
import { Cancel, Queue, Save, TimerError } from "./TimerProtocol.ts"
import * as Permission from "./TimerAuthorization.ts"
import { BackgroundScope, TimerAuthority } from "./TimerAuthority.ts"
import * as P from "../execution/Protocol.ts"

const Target = Schema.Struct({ timerId: TimerId })
const ResolveCron = Schema.Struct({
  scope: BackgroundScope,
  name: Schema.NonEmptyString.check(Schema.isMaxLength(1024)),
  sourceThread: Schema.NonEmptyString.check(Schema.isMaxLength(2048)),
})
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
const respond = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.map((value) => json(value ?? null)),
    Effect.catch((error) => {
      if (!(error instanceof TimerError)) {
        return Effect.succeed(failure("unavailable", 503))
      }
      switch (error.reason) {
        case "InvalidSchedule":
          return Effect.succeed(failure(error.reason, 400))
        case "RevisionConflict":
        case "OperationConflict":
          return Effect.succeed(failure(error.reason, 409))
        case "QueueFull":
          return Effect.succeed(failure(error.reason, 429))
        case "Forbidden":
          return Effect.succeed(failure("forbidden", 403))
        case "NotFound":
          return Effect.succeed(failure("not_found", 404))
        default:
          return Effect.succeed(failure("unavailable", 503))
      }
    }),
  )

export const makeHandler = <Requirements>(
  authorize: (
    request: Request,
  ) => Effect.Effect<AccessPrincipal, AuthenticationError, Requirements>,
) =>
  Effect.succeed(
    Effect.fn("Timers.http")(function* (request: Request) {
      const path = new URL(request.url).pathname
      if (!path.startsWith("/api/timers/")) return undefined
      const permission = yield* Permission.authorize(request, authorize)
      const principal = permission.principal
      if (
        principal._tag !== "Owner" &&
        principal._tag !== "Dashboard" &&
        principal._tag !== "Machine"
      ) {
        return failure("forbidden", 403)
      }
      const machine =
        principal._tag === "Machine"
          ? { authorizedMachineId: principal.machineId }
          : {}
      if (request.method !== "POST") return failure("method_not_allowed", 405)
      const available = yield* Effect.serviceOption(PoolClients)
      if (Option.isNone(available)) return failure("unavailable", 503)
      const pool = available.value
      switch (path) {
        case "/api/timers/resolve": {
          const input = yield* jsonInput(request, ResolveCron, 4096)
          if (principal._tag !== "Machine") return failure("forbidden", 403)
          return yield* respond(
            Effect.gen(function* () {
              const authority = yield* Effect.serviceOption(TimerAuthority)
              if (Option.isNone(authority))
                return yield* new TimerError({ reason: "DispatchUnavailable" })
              const machineId = yield* Schema.decodeUnknownEffect(P.MachineId)(
                principal.machineId,
              ).pipe(
                Effect.mapError(() => new TimerError({ reason: "Forbidden" })),
              )
              if (
                permission._tag === "Background" &&
                (permission.scope.workspaceId !== input.scope.workspaceId ||
                  permission.scope.connectionId !== input.scope.connectionId ||
                  permission.scope.actorId !== input.scope.actorId ||
                  permission.scope.plugin !== input.scope.plugin)
              )
                return yield* new TimerError({ reason: "Forbidden" })
              return yield* authority.value.resolveCronTarget(
                machineId,
                input.scope,
                input.name,
                input.sourceThread,
              )
            }),
          )
        }
        case "/api/timers/save": {
          const input = yield* jsonInput(request, ForwardSave, 16384)
          return yield* respond(
            Effect.gen(function* () {
              const timer = pool.timers(input.timerId)
              let authorizedGeneration: number | undefined
              if (permission._tag === "Background") {
                const state = yield* timer.inspect()
                authorizedGeneration = state.generation
                yield* Permission.check(permission, input.timerId, [
                  ...Permission.runsOf(state),
                  input.command.definition.run,
                ])
                yield* Permission.command(permission, input.timerId, {
                  _tag: "Save",
                  definition: input.command.definition,
                })
              }
              return yield* timer.save(
                new Save({
                  operationId: input.command.operationId,
                  expectedRevision: input.command.expectedRevision,
                  definition: input.command.definition,
                  ...machine,
                  ...(authorizedGeneration === undefined
                    ? {}
                    : { authorizedGeneration }),
                }),
              )
            }),
          )
        }
        case "/api/timers/cancel": {
          const input = yield* jsonInput(request, ForwardCancel, 4096)
          return yield* respond(
            Effect.gen(function* () {
              let authorizedGeneration: number | undefined
              if (principal._tag === "Machine") {
                const state = yield* pool.timers(input.timerId).inspect()
                if (permission._tag === "Background")
                  authorizedGeneration = state.generation
                if (state.ownerMachineId !== principal.machineId) {
                  return yield* new TimerError({ reason: "Forbidden" })
                }
                yield* Permission.check(
                  permission,
                  input.timerId,
                  Permission.runsOf(state),
                )
              }
              return yield* pool.timers(input.timerId).cancel(
                new Cancel({
                  operationId: input.command.operationId,
                  expectedRevision: input.command.expectedRevision,
                  ...machine,
                  ...(authorizedGeneration === undefined
                    ? {}
                    : { authorizedGeneration }),
                }),
              )
            }),
          )
        }
        case "/api/timers/queue": {
          const input = yield* jsonInput(request, ForwardQueue, 16384)
          return yield* respond(
            Effect.gen(function* () {
              const timer = pool.timers(input.timerId)
              const state =
                permission._tag === "Background"
                  ? yield* timer.inspect()
                  : undefined
              if (state !== undefined) {
                yield* Permission.check(permission, input.timerId, [
                  ...Permission.runsOf(state),
                  input.command.run,
                ])
                yield* Permission.command(permission, input.timerId, {
                  _tag: "Queue",
                  run: input.command.run,
                })
              }
              return yield* timer.queue(
                new Queue({
                  run: input.command.run,
                  ...machine,
                  ...(state === undefined
                    ? {}
                    : { authorizedGeneration: state.generation }),
                }),
              )
            }),
          )
        }
        case "/api/timers/inspect": {
          const input = yield* jsonInput(request, Target, 4096)
          if (principal._tag === "Machine") {
            return yield* respond(
              Effect.gen(function* () {
                const state = yield* pool
                  .timers(input.timerId)
                  .inspectForMachine(principal.machineId)
                yield* Permission.check(
                  permission,
                  input.timerId,
                  Permission.runsOf(state),
                )
                return state
              }),
            )
          }
          return yield* respond(pool.timers(input.timerId).inspect())
        }
        case "/api/timers/list": {
          const input = yield* jsonInput(request, List, 4096)
          return yield* respond(
            Effect.gen(function* () {
              const page = yield* pool.list({
                after: input.after,
                limit: input.limit,
                ...(principal._tag === "Machine"
                  ? { machineId: principal.machineId }
                  : {}),
              })
              if (permission._tag === "Interactive") return page
              const candidates = page.timers.filter(({ timerId, state }) =>
                Permission.inNamespace(
                  permission,
                  timerId,
                  Permission.runsOf(state),
                ),
              )
              if (permission.scope.plugin === "cron") {
                const timers = yield* Effect.filter(
                  candidates,
                  ({ timerId, state }) =>
                    Permission.check(
                      permission,
                      timerId,
                      Permission.runsOf(state),
                    ).pipe(
                      Effect.as(true),
                      Effect.catchTag("TimerError", (error) =>
                        error.reason === "Forbidden" ||
                        error.reason === "NotFound"
                          ? Effect.succeed(false)
                          : Effect.fail(error),
                      ),
                    ),
                  { concurrency: 4 },
                )
                return { ...page, timers }
              }
              const allowed = yield* Permission.grant(
                permission,
                candidates.flatMap(({ state }) => Permission.runsOf(state)),
              )
              return {
                ...page,
                timers: candidates.filter(({ state }) =>
                  Permission.runsOf(state).every((run) =>
                    allowed.has(run.thread),
                  ),
                ),
              }
            }),
          )
        }
        default:
          return failure("not_found", 404)
      }
    }),
  )
