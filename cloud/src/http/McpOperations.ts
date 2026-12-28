import { Effect, Option, Schema } from "effect"
import { Tool, Toolkit } from "effect/ai"
import * as AdminModel from "../admin/Model.ts"
import { Admin } from "../admin/Service.ts"
import { AuthenticationError } from "../auth/Authentication.ts"
import type { ClientCapability } from "../auth/ClientAuthorization.ts"
import { Connections, PolicyReadInput } from "../connections/Connections.ts"
import * as ConnectionModel from "../connections/Model.ts"
import * as CronModel from "../cron/Model.ts"
import { CronStore } from "../cron/Store.ts"
import { ExecutionError, ExecutionStorageError } from "../execution/Errors.ts"
import * as P from "../execution/Protocol.ts"
import { Machines, Sessions } from "../execution/Services.ts"
import { PersistenceError } from "../persistence/Model.ts"
import {
  List as TimerList,
  Page as TimerPage,
  TimerId,
} from "../entities/DirectoryProtocol.ts"
import { PoolClients } from "../entities/PoolClients.ts"
import {
  Cancel,
  Definition,
  Queue,
  Run,
  Save,
  State,
  TimerError,
} from "../entities/TimerProtocol.ts"
import { parseTimerId } from "../../../src/TimerIdentity.ts"
import { McpAccess, McpToolPolicy } from "./McpAccess.ts"
import { strictParameters } from "./McpParameters.ts"

const sessionFailure = Schema.Union([
  ExecutionError,
  ExecutionStorageError,
  AuthenticationError,
])
const machineFailure = Schema.Union([
  ExecutionError,
  ExecutionStorageError,
  AuthenticationError,
])
const scheduleFailure = Schema.Union([CronModel.CronError, AuthenticationError])
const connectionFailure = Schema.Union([PersistenceError, AuthenticationError])
const adminFailure = Schema.Union([AdminModel.AdminError, AuthenticationError])
const timerFailure = Schema.Union([TimerError, AuthenticationError])

const executorToolPolicy = {
  group: "executor",
  humanOnly: true,
} satisfies McpToolPolicy
const adminToolPolicy = {
  group: "admin",
  humanOnly: true,
} satisfies McpToolPolicy

const SessionTarget = Schema.Struct({ sessionId: P.SessionId })
const RequestTarget = Schema.Struct({ requestKey: P.RequestKey })
const MachineTarget = Schema.Struct({ machineId: P.MachineId })
const SchedulePage = Schema.Struct({
  items: Schema.Array(CronModel.CronRecord),
  next: Schema.NullOr(Schema.String),
})
const MachinePage = Schema.Struct({
  machines: Schema.Array(P.Machine),
  next: Schema.NullOr(P.MachineId),
})
const MachineListInput = Schema.Struct({
  after: Schema.NullOr(P.MachineId),
  limit: P.PageSize,
})
const ConnectionPolicyConfigure = Schema.Struct({
  ...ConnectionModel.Configure.fields,
  connectorId: P.MachineId,
})
const AdminStatusInput = Schema.Struct({
  machineId: P.MachineId,
  ...AdminModel.StatusInput.fields,
})
const AdminPluginInput = Schema.Struct({
  machineId: P.MachineId,
  ...AdminModel.PluginInput.fields,
})
const AdminForgetInput = Schema.Struct({
  machineId: P.MachineId,
  ...AdminModel.ForgetInput.fields,
})
const TimerTarget = Schema.Struct({ timerId: TimerId })
const TimerListInput = Schema.Struct({
  ...TimerList.fields,
  machineId: Schema.optionalKey(P.MachineId),
})
const TimerOperationId = Schema.NonEmptyString.check(Schema.isMaxLength(128))
const TimerRevision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const TimerSaveInput = Schema.Struct({
  timerId: TimerId,
  operationId: TimerOperationId,
  expectedRevision: TimerRevision,
  definition: Definition,
})
const TimerCancelInput = Schema.Struct({
  timerId: TimerId,
  operationId: TimerOperationId,
  expectedRevision: TimerRevision,
})
const TimerQueueInput = Schema.Struct({ timerId: TimerId, run: Run })
type TimerEntry = (typeof TimerPage.Type)["timers"][number]

export const operationsTools = Toolkit.make(
  Tool.make("session_create", {
    description:
      "Create a session pinned to a machine. Requires Executor capability for the target machine. Use the authoritative session record for later control.",
    parameters: strictParameters(P.CreateSessionInput),
    success: P.Session,
    failure: sessionFailure,
  }).annotate(McpToolPolicy, executorToolPolicy),
  Tool.make("session_get", {
    description:
      "Read a session record. Requires Executor capability for the machine owning the session.",
    parameters: strictParameters(SessionTarget),
    success: P.Session,
    failure: sessionFailure,
  })
    .annotate(Tool.Readonly, true)
    .annotate(McpToolPolicy, executorToolPolicy),
  Tool.make("session_active", {
    description:
      "Read the active unresolved attempt for a session, if any. Requires Executor capability for its authoritative machine.",
    parameters: strictParameters(SessionTarget),
    success: Schema.NullOr(P.Attempt),
    failure: sessionFailure,
  })
    .annotate(Tool.Readonly, true)
    .annotate(McpToolPolicy, executorToolPolicy),
  Tool.make("session_admit", {
    description:
      "Admit a message or plugin request to a session. Requires Executor capability for the session's authoritative machine. Reconcile by requestKey after uncertain delivery.",
    parameters: strictParameters(P.AdmitInput),
    success: P.WorkRequest,
    failure: sessionFailure,
  }).annotate(McpToolPolicy, executorToolPolicy),
  Tool.make("session_control", {
    description:
      "Queue Steer or Stop control for a session with an active attempt. Requires Executor capability for the session's authoritative machine.",
    parameters: strictParameters(P.ControlInput),
    success: P.Control,
    failure: sessionFailure,
  }).annotate(McpToolPolicy, executorToolPolicy),
  Tool.make("session_cancel_pending", {
    description:
      "Cancel a pending work request using its requestKey. Requires Executor capability for the machine owning the request's session. Does not stop an already claimed attempt.",
    parameters: strictParameters(RequestTarget),
    success: Schema.Null,
    failure: sessionFailure,
  }).annotate(McpToolPolicy, executorToolPolicy),
  Tool.make("session_reassign", {
    description:
      "Reassign a session to another machine using its expectedRevision. Requires Executor capability for both the current source machine and the destination.",
    parameters: strictParameters(P.ReassignInput),
    success: P.Session,
    failure: sessionFailure,
  }).annotate(McpToolPolicy, executorToolPolicy),
  Tool.make("session_reset", {
    description:
      "Reset a session to a successor using its expectedRevision. Requires Executor capability for the source session's authoritative machine. Reconcile with session_get after uncertain delivery.",
    parameters: strictParameters(P.ResetInput),
    success: P.Session,
    failure: sessionFailure,
  }).annotate(McpToolPolicy, executorToolPolicy),
  Tool.make("session_resolve_stopped", {
    description:
      "Resolve an active attempt as stopped after verifying the process stopped. Requires Executor capability for the session's authoritative machine. Use this instead of owner-confirmed reconcile.",
    parameters: strictParameters(P.ResolveStoppedInput),
    success: P.Attempt,
    failure: sessionFailure,
  }).annotate(McpToolPolicy, executorToolPolicy),
  Tool.make("schedule_list", {
    description:
      "List cron schedules in a workspace. Requires Executor capability for the requested machine, or filters results to machines the caller may execute on. Continue with next as after.",
    parameters: strictParameters(CronModel.List),
    success: SchedulePage,
    failure: scheduleFailure,
  })
    .annotate(Tool.Readonly, true)
    .annotate(McpToolPolicy, executorToolPolicy),
  Tool.make("schedule_get", {
    description:
      "Read a cron schedule by workspace and name. Requires Executor capability for the schedule's target machine.",
    parameters: strictParameters(CronModel.Address),
    success: Schema.NullOr(CronModel.CronRecord),
    failure: scheduleFailure,
  })
    .annotate(Tool.Readonly, true)
    .annotate(McpToolPolicy, executorToolPolicy),
  Tool.make("schedule_save", {
    description:
      "Save a cron schedule using its expectedRevision. Requires Executor capability for the target machine. The job ID and target machine cannot change through save.",
    parameters: strictParameters(CronModel.Save),
    success: CronModel.CronRecord,
    failure: scheduleFailure,
  }).annotate(McpToolPolicy, executorToolPolicy),
  Tool.make("schedule_remove", {
    description:
      "Remove a saved cron schedule using its expectedRevision. Requires Executor capability for its target machine.",
    parameters: strictParameters(CronModel.Remove),
    success: CronModel.CronRecord,
    failure: scheduleFailure,
  }).annotate(McpToolPolicy, executorToolPolicy),
  Tool.make("schedule_retarget", {
    description:
      "Retarget a disabled, idle cron schedule to another machine using its expectedRevision. Requires Executor capability for both its current machine and the destination.",
    parameters: strictParameters(CronModel.Retarget),
    success: CronModel.CronRecord,
    failure: scheduleFailure,
  }).annotate(McpToolPolicy, executorToolPolicy),
  Tool.make("machine_list", {
    description:
      "List registered machine metadata: names, capabilities, presence, revocation and revisions. Requires Admin capability per machine; clients see only bound machines. Never issues credentials.",
    parameters: strictParameters(MachineListInput),
    success: MachinePage,
    failure: machineFailure,
  })
    .annotate(Tool.Readonly, true)
    .annotate(McpToolPolicy, adminToolPolicy),
  Tool.make("machine_status", {
    description:
      "Read registered machine metadata and status. Requires Admin capability for that machine. Never returns credential material.",
    parameters: strictParameters(MachineTarget),
    success: P.Machine,
    failure: machineFailure,
  })
    .annotate(Tool.Readonly, true)
    .annotate(McpToolPolicy, adminToolPolicy),
  Tool.make("machine_revoke", {
    description:
      "Revoke a registered machine so future machine authentication and new work assignment stop. Requires Admin capability for that machine. Does not issue credentials.",
    parameters: strictParameters(MachineTarget),
    success: Schema.Null,
    failure: machineFailure,
  }).annotate(McpToolPolicy, adminToolPolicy),
  Tool.make("connection_policy_configure", {
    description:
      "Configure the actor allowlist for a connector-owned connection and its expectedRevision. Requires Admin capability for the connector machine. Never returns secrets.",
    parameters: strictParameters(ConnectionPolicyConfigure),
    success: ConnectionModel.Policy,
    failure: connectionFailure,
  }).annotate(McpToolPolicy, adminToolPolicy),
  Tool.make("timer_list", {
    description:
      "List machine-assigned physical timers and their durable state. Requires Executor capability for the requested machine, or returns only timers bound to machines the caller may execute on. Continue with next as after.",
    parameters: strictParameters(TimerListInput),
    success: TimerPage,
    failure: timerFailure,
  })
    .annotate(Tool.Readonly, true)
    .annotate(McpToolPolicy, executorToolPolicy),
  Tool.make("timer_inspect", {
    description:
      "Inspect one timer's desired definition, active run, queue and wake time. Requires Executor capability for the machine encoded in the timer ID and verifies the durable owner and runs belong to that machine.",
    parameters: strictParameters(TimerTarget),
    success: State,
    failure: timerFailure,
  })
    .annotate(Tool.Readonly, true)
    .annotate(McpToolPolicy, executorToolPolicy),
  Tool.make("timer_save", {
    description:
      "Save or replace a timer definition using its expectedRevision and operationId. Requires Executor capability for the machine encoded in the timer ID; the definition run must match that machine and plugin. Reconcile by timer_inspect after uncertain delivery.",
    parameters: strictParameters(TimerSaveInput),
    success: TimerRevision,
    failure: timerFailure,
  }).annotate(McpToolPolicy, executorToolPolicy),
  Tool.make("timer_cancel", {
    description:
      "Cancel a timer's desired definition using its expectedRevision and operationId. Requires Executor capability for the machine encoded in the timer ID. Reconcile by timer_inspect after uncertain delivery.",
    parameters: strictParameters(TimerCancelInput),
    success: TimerRevision,
    failure: timerFailure,
  }).annotate(McpToolPolicy, executorToolPolicy),
  Tool.make("timer_queue", {
    description:
      "Queue an immediate timer run for an existing timer identity. Requires Executor capability for the timer machine and a run matching that machine and plugin. Native executors use the worker protocol; this owner-facing path mirrors the existing interactive HTTP control.",
    parameters: strictParameters(TimerQueueInput),
    success: Schema.Null,
    failure: timerFailure,
  }).annotate(McpToolPolicy, executorToolPolicy),
  Tool.make("connection_policy_read", {
    description:
      "Read the actor allowlist and revision for a connector-owned connection. Requires Admin capability for the authoritative connector machine. Returns null only when the designated connection has no stored policy.",
    parameters: strictParameters(PolicyReadInput),
    success: Schema.NullOr(ConnectionModel.Policy),
    failure: connectionFailure,
  })
    .annotate(Tool.Readonly, true)
    .annotate(McpToolPolicy, adminToolPolicy),
  Tool.make("admin_status", {
    description:
      "Read recent turn failure and usage aggregates plus timer counts for a machine-owned workspace. Requires Admin capability for that machine. Returns no prompts, credentials or timer payloads.",
    parameters: strictParameters(AdminStatusInput),
    success: AdminModel.Status,
    failure: adminFailure,
  })
    .annotate(Tool.Readonly, true)
    .annotate(McpToolPolicy, adminToolPolicy),
  Tool.make("admin_drop_plugin", {
    description:
      "Drop machine-private plugin values through compare-and-set and clean obsolete chunks. Requires Admin capability for that machine. Refuses cron plugin data.",
    parameters: strictParameters(AdminPluginInput),
    success: AdminModel.Dropped,
    failure: adminFailure,
  }).annotate(McpToolPolicy, adminToolPolicy),
  Tool.make("admin_purge_timers", {
    description:
      "Cancel machine-assigned physical timers for one plugin. Requires Admin capability for that machine. Refuses cron timers.",
    parameters: strictParameters(AdminPluginInput),
    success: AdminModel.Purged,
    failure: adminFailure,
  }).annotate(McpToolPolicy, adminToolPolicy),
  Tool.make("admin_forget_connection", {
    description:
      "Clear non-reserved connector resume state for a designated connection. Requires Admin capability for that machine. Never deletes workspace content.",
    parameters: strictParameters(AdminForgetInput),
    success: Schema.Null,
    failure: adminFailure,
  }).annotate(McpToolPolicy, adminToolPolicy),
)

const pageLimit = 1000
const alreadyForbidden = (error: AuthenticationError) =>
  error.reason === "forbidden"

export const operationsHandlers = operationsTools.toLayer(
  Effect.gen(function* () {
    const access = yield* McpAccess
    const sessions = yield* Sessions
    const machines = yield* Machines
    const cron = yield* CronStore
    const connections = yield* Connections
    const admin = yield* Admin

    const requireExecutor = (machineId: P.MachineId) =>
      access.require({ _tag: "Executor", machineId })
    const requireAdmin = (machineId: P.MachineId) =>
      access.require({ _tag: "Admin", machineId })
    const allowedCapability = (capability: ClientCapability) =>
      access.require(capability).pipe(
        Effect.as(true),
        Effect.catchTag("AuthenticationError", (error) =>
          alreadyForbidden(error) ? Effect.succeed(false) : Effect.fail(error),
        ),
      )
    const sessionFor = Effect.fn("McpOperations.sessionFor")(function* (
      sessionId: P.SessionId,
    ) {
      const session = yield* sessions.get(sessionId)
      yield* requireExecutor(session.machineId)
      return session
    })

    const timerCall = <A, E>(
      effect: Effect.Effect<A, E>,
    ): Effect.Effect<A, TimerError> =>
      effect.pipe(
        Effect.mapError((error) =>
          error instanceof TimerError
            ? error
            : new TimerError({ reason: "DispatchUnavailable" }),
        ),
      )
    const timerTarget = Effect.fn("McpOperations.timerTarget")(function* (
      timerId: string,
    ) {
      const identity = parseTimerId(timerId)
      if (identity === null)
        return yield* new TimerError({ reason: "Forbidden" })
      const machineId = yield* Schema.decodeUnknownEffect(P.MachineId)(
        identity.machineId,
      ).pipe(Effect.mapError(() => new TimerError({ reason: "Forbidden" })))
      yield* requireExecutor(machineId)
      return { machineId, plugin: identity.plugin, name: identity.name }
    })
    const timerMachine = (timerId: string): P.MachineId | null => {
      const identity = parseTimerId(timerId)
      if (identity === null) return null
      const decoded = Schema.decodeUnknownOption(P.MachineId)(
        identity.machineId,
      )
      return Option.isSome(decoded) ? decoded.value : null
    }
    const pool = yield* PoolClients

    const filterSchedules = Effect.fn("McpOperations.filterSchedules")(
      function* (input: typeof CronModel.List.Type) {
        const items: Array<CronModel.CronRecord> = []
        let after = input.after
        for (let pageNumber = 0; pageNumber < pageLimit; pageNumber++) {
          const page = yield* cron.list({
            workspaceId: input.workspaceId,
            limit: input.limit,
            ...(after === undefined ? {} : { after }),
          })
          for (const record of page.items) {
            if (
              yield* allowedCapability({
                _tag: "Executor",
                machineId: record.targetMachineId,
              })
            ) {
              if (items.length === input.limit) {
                const last = items[items.length - 1]
                if (last === undefined) {
                  return yield* new CronModel.CronError({ reason: "storage" })
                }
                return { items, next: last.name }
              }
              items.push(record)
            }
          }
          if (items.length === input.limit) {
            if (page.next === null) return { items, next: null }
            const last = items[items.length - 1]
            if (last === undefined) {
              return yield* new CronModel.CronError({ reason: "storage" })
            }
            return { items, next: last.name }
          }
          if (page.next === null) return { items, next: null }
          after = page.next
        }
        return yield* new CronModel.CronError({ reason: "storage" })
      },
    )

    const filterMachines = Effect.fn("McpOperations.filterMachines")(
      function* (input: {
        readonly after: P.MachineId | null
        readonly limit: number
      }) {
        const items: Array<P.Machine> = []
        let after = input.after
        for (let pageNumber = 0; pageNumber < pageLimit; pageNumber++) {
          const listed: {
            readonly machines: ReadonlyArray<P.Machine>
            readonly next: P.MachineId | null
          } = yield* machines.list({ after, limit: input.limit })
          for (const machine of listed.machines) {
            if (
              yield* allowedCapability({
                _tag: "Admin",
                machineId: machine.machineId,
              })
            ) {
              if (items.length === input.limit) {
                const last = items[items.length - 1]
                if (last === undefined) {
                  return yield* new ExecutionStorageError({
                    reason: "Unavailable",
                  })
                }
                return { items, next: last.machineId }
              }
              items.push(machine)
            }
          }
          if (items.length === input.limit) {
            if (listed.next === null) return { items, next: null }
            const last = items[items.length - 1]
            if (last === undefined) {
              return yield* new ExecutionStorageError({
                reason: "Unavailable",
              })
            }
            return { items, next: last.machineId }
          }
          if (listed.next === null) return { items, next: null }
          after = listed.next
        }
        return yield* new ExecutionStorageError({ reason: "Unavailable" })
      },
    )

    const filterTimers = Effect.fn("McpOperations.filterTimers")(function* (
      input: typeof TimerListInput.Type,
    ) {
      const items: Array<TimerEntry> = []
      let after = input.after ?? undefined
      for (let pageNumber = 0; pageNumber < pageLimit; pageNumber++) {
        const listed = yield* timerCall(
          pool.list({ after: after ?? null, limit: input.limit }),
        )
        for (const entry of listed.timers) {
          const machineId = timerMachine(entry.timerId)
          if (machineId === null) continue
          const allowed =
            input.machineId !== undefined
              ? machineId === input.machineId
              : yield* allowedCapability({
                  _tag: "Executor",
                  machineId,
                })
          if (!allowed) continue
          if (items.length === input.limit) {
            const last = items[items.length - 1]
            if (last === undefined) {
              return yield* new TimerError({ reason: "DispatchUnavailable" })
            }
            return { items, next: last.timerId }
          }
          items.push(entry)
        }
        if (items.length === input.limit) {
          if (listed.next === null) return { items, next: null }
          const last = items[items.length - 1]
          if (last === undefined) {
            return yield* new TimerError({ reason: "DispatchUnavailable" })
          }
          return { items, next: last.timerId }
        }
        if (listed.next === null) return { items, next: null }
        after = listed.next
      }
      return yield* new TimerError({ reason: "DispatchUnavailable" })
    })

    return operationsTools.of({
      session_create: Effect.fn("McpOperations.session_create")(function* (
        input: typeof P.CreateSessionInput.Type,
      ) {
        yield* requireExecutor(input.machineId)
        return yield* sessions.create(input)
      }),
      session_get: Effect.fn("McpOperations.session_get")(function* (
        input: typeof SessionTarget.Type,
      ) {
        return yield* sessionFor(input.sessionId)
      }),
      session_active: Effect.fn("McpOperations.session_active")(function* (
        input: typeof SessionTarget.Type,
      ) {
        const session = yield* sessionFor(input.sessionId)
        return yield* sessions.active(input.sessionId, session.machineId)
      }),
      session_admit: Effect.fn("McpOperations.session_admit")(function* (
        input: typeof P.AdmitInput.Type,
      ) {
        const session = yield* sessionFor(input.sessionId)
        return yield* sessions.admit({
          ...input,
          expectedMachineId: session.machineId,
        })
      }),
      session_control: Effect.fn("McpOperations.session_control")(function* (
        input: typeof P.ControlInput.Type,
      ) {
        const session = yield* sessionFor(input.sessionId)
        return yield* sessions.control({
          ...input,
          expectedMachineId: session.machineId,
        })
      }),
      session_cancel_pending: Effect.fn("McpOperations.session_cancel_pending")(
        function* (input: typeof RequestTarget.Type) {
          const machineId = yield* sessions.requestMachine(input.requestKey)
          yield* requireExecutor(machineId)
          yield* sessions.cancelPending(input.requestKey, machineId)
          return null
        },
      ),
      session_reassign: Effect.fn("McpOperations.session_reassign")(function* (
        input: typeof P.ReassignInput.Type,
      ) {
        const session = yield* sessionFor(input.sessionId)
        if (session.revision !== input.expectedRevision) {
          return yield* new ExecutionError({ reason: "RevisionConflict" })
        }
        if (input.machineId !== session.machineId) {
          yield* requireExecutor(input.machineId)
        }
        return yield* sessions.reassign({
          ...input,
          expectedMachineId: session.machineId,
        })
      }),
      session_reset: Effect.fn("McpOperations.session_reset")(function* (
        input: typeof P.ResetInput.Type,
      ) {
        const session = yield* sessionFor(input.sessionId)
        if (session.revision !== input.expectedRevision) {
          return yield* new ExecutionError({ reason: "RevisionConflict" })
        }
        return yield* sessions.reset({
          ...input,
          expectedMachineId: session.machineId,
        })
      }),
      session_resolve_stopped: Effect.fn(
        "McpOperations.session_resolve_stopped",
      )(function* (input: typeof P.ResolveStoppedInput.Type) {
        const session = yield* sessionFor(input.execution.sessionId)
        if (input.execution.machine.machineId !== session.machineId) {
          return yield* new ExecutionError({ reason: "WrongMachine" })
        }
        return yield* sessions.resolveStopped({
          ...input,
          expectedMachineId: session.machineId,
        })
      }),
      schedule_list: Effect.fn("McpOperations.schedule_list")(function* (
        input: typeof CronModel.List.Type,
      ) {
        if (input.targetMachineId !== undefined) {
          yield* requireExecutor(input.targetMachineId)
          return yield* cron.list(input)
        }
        if (!access.groups.includes("executor")) {
          return yield* new AuthenticationError({ reason: "forbidden" })
        }
        return yield* filterSchedules(input)
      }),
      schedule_get: Effect.fn("McpOperations.schedule_get")(function* (
        input: typeof CronModel.Address.Type,
      ) {
        const record = yield* cron.get(input)
        if (record === null) return null
        yield* requireExecutor(record.targetMachineId)
        return record
      }),
      schedule_save: Effect.fn("McpOperations.schedule_save")(function* (
        input: typeof CronModel.Save.Type,
      ) {
        yield* requireExecutor(input.targetMachineId)
        return yield* cron.save(CronModel.Actor.make({ _tag: "Owner" }), input)
      }),
      schedule_remove: Effect.fn("McpOperations.schedule_remove")(function* (
        input: typeof CronModel.Remove.Type,
      ) {
        const record = yield* cron.get({
          workspaceId: input.workspaceId,
          name: input.name,
        })
        if (record === null) {
          return yield* new CronModel.CronError({ reason: "not_found" })
        }
        if (record.revision !== input.expectedRevision) {
          return yield* new CronModel.CronError({ reason: "conflict" })
        }
        yield* requireExecutor(record.targetMachineId)
        if (record.job === null) {
          return yield* new CronModel.CronError({ reason: "not_found" })
        }
        return yield* cron.remove(
          CronModel.Actor.make({ _tag: "Owner" }),
          input,
        )
      }),
      schedule_retarget: Effect.fn("McpOperations.schedule_retarget")(
        function* (input: typeof CronModel.Retarget.Type) {
          const record = yield* cron.get({
            workspaceId: input.workspaceId,
            name: input.name,
          })
          if (record === null) {
            return yield* new CronModel.CronError({ reason: "not_found" })
          }
          if (record.revision !== input.expectedRevision) {
            return yield* new CronModel.CronError({ reason: "conflict" })
          }
          yield* requireExecutor(record.targetMachineId)
          if (input.targetMachineId !== record.targetMachineId) {
            yield* requireExecutor(input.targetMachineId)
          }
          return yield* cron.retarget(
            CronModel.Actor.make({ _tag: "Owner" }),
            input,
          )
        },
      ),
      machine_list: Effect.fn("McpOperations.machine_list")(function* (
        input: typeof MachineListInput.Type,
      ) {
        if (!access.groups.includes("admin")) {
          return yield* new AuthenticationError({ reason: "forbidden" })
        }
        const page = yield* filterMachines({
          after: input.after,
          limit: input.limit,
        })
        return { machines: page.items, next: page.next }
      }),
      machine_status: Effect.fn("McpOperations.machine_status")(function* (
        input: typeof MachineTarget.Type,
      ) {
        yield* requireAdmin(input.machineId)
        let after: P.MachineId | null = null
        for (let pageNumber = 0; pageNumber < pageLimit; pageNumber++) {
          const listed: {
            readonly machines: ReadonlyArray<P.Machine>
            readonly next: P.MachineId | null
          } = yield* machines.list({ after, limit: 100 })
          const found = listed.machines.find(
            (machine) => machine.machineId === input.machineId,
          )
          if (found !== undefined) return found
          if (listed.next === null) {
            return yield* new ExecutionError({ reason: "NotFound" })
          }
          after = listed.next
        }
        return yield* new ExecutionStorageError({ reason: "Unavailable" })
      }),
      machine_revoke: Effect.fn("McpOperations.machine_revoke")(function* (
        input: typeof MachineTarget.Type,
      ) {
        yield* requireAdmin(input.machineId)
        yield* machines.revoke(input.machineId)
        return null
      }),
      connection_policy_configure: Effect.fn(
        "McpOperations.connection_policy_configure",
      )(function* (input: typeof ConnectionPolicyConfigure.Type) {
        yield* requireAdmin(input.connectorId)
        return yield* connections.configure(input)
      }),
      connection_policy_read: Effect.fn("McpOperations.connection_policy_read")(
        function* (input: typeof PolicyReadInput.Type) {
          yield* requireAdmin(input.connectorId)
          return yield* connections.policy(input)
        },
      ),
      timer_list: Effect.fn("McpOperations.timer_list")(function* (
        input: typeof TimerListInput.Type,
      ) {
        if (input.machineId !== undefined) {
          yield* requireExecutor(input.machineId)
        } else if (!access.groups.includes("executor")) {
          return yield* new AuthenticationError({ reason: "forbidden" })
        }
        const page = yield* filterTimers(input)
        return { timers: page.items, next: page.next }
      }),
      timer_inspect: Effect.fn("McpOperations.timer_inspect")(function* (
        input: typeof TimerTarget.Type,
      ) {
        const target = yield* timerTarget(input.timerId)
        return yield* timerCall(
          pool.timers(input.timerId).inspectForMachine(target.machineId),
        )
      }),
      timer_save: Effect.fn("McpOperations.timer_save")(function* (
        input: typeof TimerSaveInput.Type,
      ) {
        const target = yield* timerTarget(input.timerId)
        const run = input.definition.run
        if (
          run.machineId !== target.machineId ||
          run.plugin !== target.plugin
        ) {
          return yield* new TimerError({ reason: "Forbidden" })
        }
        return yield* timerCall(
          pool.timers(input.timerId).save(
            new Save({
              operationId: input.operationId,
              expectedRevision: input.expectedRevision,
              definition: input.definition,
              authorizedMachineId: target.machineId,
            }),
          ),
        )
      }),
      timer_cancel: Effect.fn("McpOperations.timer_cancel")(function* (
        input: typeof TimerCancelInput.Type,
      ) {
        const target = yield* timerTarget(input.timerId)
        return yield* timerCall(
          pool.timers(input.timerId).cancel(
            new Cancel({
              operationId: input.operationId,
              expectedRevision: input.expectedRevision,
              authorizedMachineId: target.machineId,
            }),
          ),
        )
      }),
      timer_queue: Effect.fn("McpOperations.timer_queue")(function* (
        input: typeof TimerQueueInput.Type,
      ) {
        const target = yield* timerTarget(input.timerId)
        if (
          input.run.machineId !== target.machineId ||
          input.run.plugin !== target.plugin
        ) {
          return yield* new TimerError({ reason: "Forbidden" })
        }
        yield* timerCall(
          pool.timers(input.timerId).queue(
            new Queue({
              run: input.run,
              authorizedMachineId: target.machineId,
            }),
          ),
        )
        return null
      }),
      admin_status: Effect.fn("McpOperations.admin_status")(function* (
        input: typeof AdminStatusInput.Type,
      ) {
        yield* requireAdmin(input.machineId)
        return yield* admin.status(input.machineId, {
          timezone: input.timezone,
          ...(input.workspaceId === undefined
            ? {}
            : { workspaceId: input.workspaceId }),
        })
      }),
      admin_drop_plugin: Effect.fn("McpOperations.admin_drop_plugin")(
        function* (input: typeof AdminPluginInput.Type) {
          yield* requireAdmin(input.machineId)
          return yield* admin.dropPlugin(input.machineId, {
            plugin: input.plugin,
            ...(input.workspaceId === undefined
              ? {}
              : { workspaceId: input.workspaceId }),
          })
        },
      ),
      admin_purge_timers: Effect.fn("McpOperations.admin_purge_timers")(
        function* (input: typeof AdminPluginInput.Type) {
          yield* requireAdmin(input.machineId)
          return yield* admin.purgeTimers(input.machineId, {
            plugin: input.plugin,
            ...(input.workspaceId === undefined
              ? {}
              : { workspaceId: input.workspaceId }),
          })
        },
      ),
      admin_forget_connection: Effect.fn(
        "McpOperations.admin_forget_connection",
      )(function* (input: typeof AdminForgetInput.Type) {
        yield* requireAdmin(input.machineId)
        yield* admin.forgetConnection(input.machineId, {
          connection: input.connection,
          ...(input.workspaceId === undefined
            ? {}
            : { workspaceId: input.workspaceId }),
        })
        return null
      }),
    })
  }),
)
