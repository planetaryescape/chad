import { Effect, Match, Option, Schema } from "effect"
import {
  Authentication,
  AuthenticationError,
  type Principal,
} from "../auth/Authentication.ts"
import type { AccessPrincipal } from "../auth/ClientAccess.ts"
import { credentialsFromRequest } from "../auth/Http.ts"
import * as P from "../execution/Protocol.ts"
import { BackgroundScope, TimerAuthority } from "./TimerAuthority.ts"
import { type Run, type State, TimerError } from "./TimerProtocol.ts"
import { parseTimerId, timerPrefix } from "../../../src/TimerIdentity.ts"

export type Permission =
  | { readonly _tag: "Interactive"; readonly principal: Principal }
  | {
      readonly _tag: "Background"
      readonly principal: {
        readonly _tag: "Machine"
        readonly machineId: string
      }
      readonly machineId: P.MachineId
      readonly scope: BackgroundScope
      readonly authority: TimerAuthority["Service"]
    }

export const authorize = <Requirements>(
  request: Request,
  interactive: (
    request: Request,
  ) => Effect.Effect<AccessPrincipal, AuthenticationError, Requirements>,
) =>
  Effect.gen(function* () {
    const credentials = yield* credentialsFromRequest(request)
    if (
      credentials.machineId === undefined ||
      request.headers.has("x-chad-execution")
    ) {
      const principal = yield* Match.value(yield* interactive(request)).pipe(
        Match.when({ _tag: "Client" }, () =>
          Effect.fail(new AuthenticationError({ reason: "forbidden" })),
        ),
        Match.when({ _tag: "Owner" }, (principal) => Effect.succeed(principal)),
        Match.when({ _tag: "Dashboard" }, (principal) =>
          Effect.succeed(principal),
        ),
        Match.when({ _tag: "Machine" }, (principal) =>
          Effect.succeed(principal),
        ),
        Match.exhaustive,
      )
      return {
        _tag: "Interactive",
        principal,
      } satisfies Permission
    }
    const header = request.headers.get("x-chad-timer-scope")
    if (header === null || new TextEncoder().encode(header).length > 4096) {
      return yield* new AuthenticationError({ reason: "forbidden" })
    }
    const auth = yield* Authentication
    const principal = yield* auth.machine(credentials)
    if (principal._tag !== "Machine") {
      return yield* new AuthenticationError({ reason: "forbidden" })
    }
    const machineId = yield* Schema.decodeUnknownEffect(P.MachineId)(
      principal.machineId,
    ).pipe(
      Effect.mapError(() => new AuthenticationError({ reason: "forbidden" })),
    )
    const value: unknown = yield* Effect.try({
      try: () => JSON.parse(header),
      catch: () => new AuthenticationError({ reason: "forbidden" }),
    })
    const scope = yield* Schema.decodeUnknownEffect(BackgroundScope, {
      onExcessProperty: "error",
    })(value).pipe(
      Effect.mapError(() => new AuthenticationError({ reason: "forbidden" })),
    )
    const available = yield* Effect.serviceOption(TimerAuthority)
    if (Option.isNone(available)) {
      return yield* new AuthenticationError({ reason: "unavailable" })
    }
    yield* available.value.authorizeBackground(machineId, scope, []).pipe(
      Effect.mapError(
        (error) =>
          new AuthenticationError({
            reason:
              error.reason === "Forbidden" || error.reason === "NotFound"
                ? "forbidden"
                : "unavailable",
          }),
      ),
    )
    return {
      _tag: "Background",
      principal,
      machineId,
      scope,
      authority: available.value,
    } satisfies Permission
  })

export const runsOf = (state: State): ReadonlyArray<Run> => [
  ...state.queued.map((entry) => entry.run),
  ...(state.desired === null ? [] : [state.desired.run]),
  ...(state.active === null ? [] : [state.active.run]),
]

export const inNamespace = (
  permission: Permission,
  timerId: string,
  runs: ReadonlyArray<Run>,
) =>
  permission._tag === "Interactive" ||
  (timerId.startsWith(
    timerPrefix(permission.machineId, permission.scope.plugin),
  ) &&
    runs.every(
      (run) =>
        run.plugin === permission.scope.plugin &&
        run.machineId === permission.machineId &&
        Schema.is(P.ThreadId)(run.thread),
    ))

export const grant = Effect.fnUntraced(function* (
  permission: Permission,
  runs: ReadonlyArray<Run>,
) {
  if (permission._tag === "Interactive")
    return new Set(runs.map((run) => run.thread))
  const threads = yield* Schema.decodeUnknownEffect(Schema.Array(P.ThreadId))([
    ...new Set(runs.map((run) => run.thread)),
  ]).pipe(Effect.mapError(() => new TimerError({ reason: "Forbidden" })))
  return new Set<string>(
    yield* permission.authority.authorizeBackground(
      permission.machineId,
      permission.scope,
      threads,
    ),
  )
})

export const check = Effect.fnUntraced(function* (
  permission: Permission,
  timerId: string,
  runs: ReadonlyArray<Run>,
) {
  if (!inNamespace(permission, timerId, runs)) {
    return yield* new TimerError({ reason: "Forbidden" })
  }
  if (permission._tag === "Background" && permission.scope.plugin === "cron") {
    const identity = parseTimerId(timerId)
    if (identity === null) return yield* new TimerError({ reason: "Forbidden" })
    yield* permission.authority.authorizeCronTimer(
      permission.machineId,
      permission.scope,
      identity.name,
    )
  }
  const allowed = yield* grant(permission, runs)
  if (runs.some((run) => !allowed.has(run.thread))) {
    return yield* new TimerError({ reason: "Forbidden" })
  }
  if (permission._tag === "Background" && permission.scope.plugin !== "cron") {
    const mentions = new Set(
      runs.flatMap((run) => (run.mention === null ? [] : [run.mention])),
    )
    for (const actorId of mentions) {
      yield* permission.authority.authorizeBackground(
        permission.machineId,
        {
          ...permission.scope,
          actorId,
        },
        [],
      )
    }
  }
})

export const command = Effect.fnUntraced(function* (
  permission: Permission,
  timerId: string,
  command: Parameters<TimerAuthority["Service"]["authorizeCronCommand"]>[3],
) {
  if (permission._tag !== "Background" || permission.scope.plugin !== "cron")
    return
  const identity = parseTimerId(timerId)
  if (identity === null) return yield* new TimerError({ reason: "Forbidden" })
  yield* permission.authority.authorizeCronCommand(
    permission.machineId,
    permission.scope,
    identity.name,
    command,
  )
})
