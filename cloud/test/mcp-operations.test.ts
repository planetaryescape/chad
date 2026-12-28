import { SELF } from "cloudflare:test"
import { env } from "cloudflare:workers"
import { Effect, Layer, Redacted, Schema, Stream } from "effect"
import { expect, it } from "vitest"
import { timerId } from "../../src/TimerIdentity.ts"
import * as AdminModel from "../src/admin/Model.ts"
import { layer as adminLayer } from "../src/admin/Service.ts"
import { AuthenticationError } from "../src/auth/Authentication.ts"
import {
  ClientId,
  ClientPrincipal,
  type ClientGrant,
} from "../src/auth/ClientCredentials.ts"
import { layer as admissionLayer } from "../src/connections/AdmissionD1.ts"
import { layer as connectionsLayer } from "../src/connections/Connections.ts"
import * as ConnectionModel from "../src/connections/Model.ts"
import * as CronModel from "../src/cron/Model.ts"
import { CronStore, layer as cronStoreLayer } from "../src/cron/Store.ts"
import { layer as cronThreadAssignmentLayer } from "../src/entities/CronThreadAssignmentD1.ts"
import { Page as TimerPage } from "../src/entities/DirectoryProtocol.ts"
import { layer as poolLayer } from "../src/entities/PoolClients.ts"
import {
  State as TimerState,
  TimerError,
} from "../src/entities/TimerProtocol.ts"
import { layerD1 } from "../src/execution/D1.ts"
import { ExecutionError } from "../src/execution/Errors.ts"
import * as P from "../src/execution/Protocol.ts"
import {
  Execution,
  ExecutionRuntime,
  Machines,
  Sessions,
} from "../src/execution/Services.ts"
import {
  McpAccess,
  callerOf,
  makeMcpAccess,
  type McpCaller,
} from "../src/http/McpAccess.ts"
import {
  operationsHandlers,
  operationsTools,
} from "../src/http/McpOperations.ts"
import { ConnectionStore } from "../src/persistence/ConnectionStore.ts"
import * as Persistence from "../src/persistence/Live.ts"
import { D1Binding } from "../src/storage/D1.ts"

const a = P.MachineId.make("machine-a")
const b = P.MachineId.make("machine-b")
const ia = P.IncarnationId.make("incarnation-a")
const ib = P.IncarnationId.make("incarnation-b")

const makeBaseLayer = () => {
  const database = Layer.succeed(D1Binding, env.DB)
  const runtime = Layer.sync(ExecutionRuntime, () => {
    let sequence = 0
    return ExecutionRuntime.of({
      now: Effect.succeed(1_800_000_000_000),
      nextAttemptId: Effect.sync(() =>
        P.AttemptId.make(`mcp-attempt-${++sequence}`),
      ),
    })
  })
  const execution = layerD1.pipe(Layer.provide(Layer.merge(database, runtime)))
  const persistence = Persistence.layer.pipe(Layer.provide(database))
  const pool = poolLayer(SELF, Redacted.make("entities-proof"))
  const admission = admissionLayer.pipe(
    Layer.provide(Layer.merge(database, runtime)),
  )
  const connections = connectionsLayer.pipe(
    Layer.provide(
      Layer.mergeAll(database, runtime, execution, persistence, admission),
    ),
  )
  const cron = cronStoreLayer.pipe(
    Layer.provide(
      Layer.merge(
        database,
        cronThreadAssignmentLayer.pipe(Layer.provide(database)),
      ),
    ),
  )
  const admin = adminLayer.pipe(
    Layer.provide(Layer.mergeAll(database, persistence, pool)),
  )
  return Layer.mergeAll(
    database,
    runtime,
    execution,
    persistence,
    pool,
    connections,
    cron,
    admin,
  )
}

type OperationsToolkit = Effect.Success<typeof operationsTools>
type BaseContext =
  ReturnType<typeof makeBaseLayer> extends Layer.Layer<
    infer ROut,
    infer _E,
    infer _RIn
  >
    ? ROut
    : never

const toolkitFor = (caller: McpCaller, principal?: ClientPrincipal) =>
  operationsTools.pipe(
    Effect.provide(operationsHandlers),
    Effect.provideService(McpAccess, makeMcpAccess(caller, principal)),
  )

const clientFor = (grants: ReadonlyArray<ClientGrant>) =>
  Schema.decodeUnknownEffect(ClientPrincipal)({
    _tag: "Client",
    clientId: ClientId.make("mcp-operations-client"),
    grants,
  })

const callTool = <Name extends keyof typeof operationsTools.tools>(
  toolkit: OperationsToolkit,
  name: Name,
  params: Schema.Json,
) =>
  toolkit.handle(name, params).pipe(
    Effect.flatMap(Stream.runCollect),
    Effect.map((results) => {
      const result = results[0]
      if (result === undefined) throw new Error("Missing tool result")
      if (result.isFailure) throw new Error("Unexpected tool failure result")
      return result.result
    }),
  )

const runWithBase = <A>(
  program: (
    toolkit: typeof toolkitFor,
  ) => Effect.Effect<A, unknown, BaseContext>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(makeBaseLayer())
        return yield* program(toolkitFor).pipe(Effect.provideContext(context))
      }),
    ),
  )

const seedMachines = Effect.gen(function* () {
  const machines = yield* Machines
  for (const machineId of [a, b]) {
    yield* machines.register({
      machineId,
      name: `Machine ${machineId}`,
      capabilities: ["private", "cron"],
      credentialHash: "fixture-verifier",
    })
  }
  yield* machines.connect(a, {
    machineId: a,
    incarnationId: ia,
    protocolVersion: 1,
  })
  yield* machines.connect(b, {
    machineId: b,
    incarnationId: ib,
    protocolVersion: 1,
  })
})

it("authorizes session controls by authoritative machine and requires both reassign targets", async () => {
  await runWithBase((toolkitFor) =>
    Effect.gen(function* () {
      yield* seedMachines
      const sessions = yield* Sessions
      const execution = yield* Execution
      const clientA = yield* clientFor([{ _tag: "Executor", machineIds: [a] }])
      const clientB = yield* clientFor([{ _tag: "Executor", machineIds: [b] }])
      const clientAB = yield* clientFor([
        { _tag: "Executor", machineIds: [a, b] },
      ])
      const toolkitA = yield* toolkitFor(callerOf(clientA), clientA)
      const toolkitB = yield* toolkitFor(callerOf(clientB), clientB)
      const toolkitAB = yield* toolkitFor(callerOf(clientAB), clientAB)
      const owner = yield* toolkitFor({ _tag: "Owner" })

      const sa = P.SessionId.make("session-a")
      const sb = P.SessionId.make("session-b")
      const created = yield* Schema.decodeUnknownEffect(P.Session)(
        yield* callTool(toolkitA, "session_create", {
          sessionId: sa,
          threadId: "thread-a",
          machineId: a,
        }),
      )
      expect(created.machineId).toBe(a)
      const deniedCreate = yield* Effect.flip(
        callTool(toolkitA, "session_create", {
          sessionId: P.SessionId.make("session-denied"),
          threadId: "thread-denied",
          machineId: b,
        }),
      )
      expect(deniedCreate).toBeInstanceOf(AuthenticationError)
      yield* callTool(owner, "session_create", {
        sessionId: sb,
        threadId: "thread-b",
        machineId: b,
      })
      const deniedGet = yield* Effect.flip(
        callTool(toolkitA, "session_get", { sessionId: sb }),
      )
      expect(deniedGet).toBeInstanceOf(AuthenticationError)
      const gotA = yield* Schema.decodeUnknownEffect(P.Session)(
        yield* callTool(toolkitA, "session_get", { sessionId: sa }),
      )
      expect(gotA.sessionId).toBe(sa)
      expect(
        yield* Schema.decodeUnknownEffect(Schema.NullOr(P.Attempt))(
          yield* callTool(toolkitA, "session_active", { sessionId: sa }),
        ),
      ).toBeNull()

      const deniedReassign = yield* Effect.flip(
        callTool(toolkitA, "session_reassign", {
          sessionId: sa,
          machineId: b,
          expectedRevision: 0,
        }),
      )
      expect(deniedReassign).toBeInstanceOf(AuthenticationError)
      const staleReassign = yield* Effect.flip(
        callTool(toolkitAB, "session_reassign", {
          sessionId: sa,
          machineId: b,
          expectedRevision: 9,
        }),
      )
      expect(staleReassign).toBeInstanceOf(ExecutionError)
      if (staleReassign instanceof ExecutionError) {
        expect(staleReassign.reason).toBe("RevisionConflict")
      }
      expect((yield* sessions.get(sa)).machineId).toBe(a)
      const reassigned = yield* Schema.decodeUnknownEffect(P.Session)(
        yield* callTool(toolkitAB, "session_reassign", {
          sessionId: sa,
          machineId: b,
          expectedRevision: 0,
        }),
      )
      expect(reassigned.machineId).toBe(b)
      expect(reassigned.revision).toBe(1)
      const staleGet = yield* Effect.flip(
        callTool(toolkitA, "session_get", { sessionId: sa }),
      )
      expect(staleGet).toBeInstanceOf(AuthenticationError)

      const sc = P.SessionId.make("session-c")
      const rk = P.RequestKey.make("request-c")
      yield* callTool(toolkitA, "session_create", {
        sessionId: sc,
        threadId: "thread-c",
        machineId: a,
      })
      yield* callTool(toolkitA, "session_admit", {
        sessionId: sc,
        expectedMachineId: b,
        requestKey: rk,
        turnId: "turn-c",
        payload: { _tag: "Message", text: "hello", source: "owner" },
      })
      const deniedCancel = yield* Effect.flip(
        callTool(toolkitB, "session_cancel_pending", { requestKey: rk }),
      )
      expect(deniedCancel).toBeInstanceOf(AuthenticationError)
      expect(
        yield* Schema.decodeUnknownEffect(Schema.Null)(
          yield* callTool(toolkitA, "session_cancel_pending", {
            requestKey: rk,
          }),
        ),
      ).toBeNull()
      const work = yield* execution.listWork(a, {
        incarnationId: ia,
        after: null,
        limit: 10,
      })
      expect(work.requests.map((request) => request.requestKey)).not.toContain(
        rk,
      )

      const sreset = P.SessionId.make("session-reset")
      yield* callTool(toolkitA, "session_create", {
        sessionId: sreset,
        threadId: "thread-reset",
        machineId: a,
      })
      const staleReset = yield* Effect.flip(
        callTool(toolkitA, "session_reset", {
          sessionId: sreset,
          successorId: "session-reset-next",
          expectedRevision: 9,
          operationId: "reset-stale",
        }),
      )
      expect(staleReset).toBeInstanceOf(ExecutionError)
      if (staleReset instanceof ExecutionError) {
        expect(staleReset.reason).toBe("RevisionConflict")
      }
      const reset = yield* Schema.decodeUnknownEffect(P.Session)(
        yield* callTool(toolkitA, "session_reset", {
          sessionId: sreset,
          successorId: "session-reset-next",
          expectedRevision: 0,
          operationId: "reset-op",
        }),
      )
      expect(reset.sessionId).toBe("session-reset-next")
      expect(reset.machineId).toBe(a)

      const sm = P.SessionId.make("session-mismatch")
      yield* callTool(toolkitA, "session_create", {
        sessionId: sm,
        threadId: "thread-mismatch",
        machineId: a,
      })
      const mismatchedResolve = yield* Effect.flip(
        callTool(toolkitA, "session_resolve_stopped", {
          execution: {
            sessionId: sm,
            requestKey: "request-mismatch",
            turnId: "turn-mismatch",
            attemptId: "attempt-mismatch",
            machine: { machineId: b, incarnationId: ib },
          },
          operationId: "resolve-mismatch",
          reason: "wrong machine",
        }),
      )
      expect(mismatchedResolve).toBeInstanceOf(ExecutionError)
      if (mismatchedResolve instanceof ExecutionError) {
        expect(mismatchedResolve.reason).toBe("WrongMachine")
      }

      const sr = P.SessionId.make("session-r")
      const rr = P.RequestKey.make("request-r")
      yield* callTool(toolkitA, "session_create", {
        sessionId: sr,
        threadId: "thread-r",
        machineId: a,
      })
      yield* callTool(toolkitA, "session_admit", {
        sessionId: sr,
        requestKey: rr,
        turnId: "turn-r",
        payload: { _tag: "Message", text: "run", source: "owner" },
      })
      const claimed = yield* execution.claim(a, {
        requestKey: rr,
        incarnationId: ia,
        operationId: P.OperationId.make("claim-r"),
      })
      if (claimed._tag !== "Granted") throw new Error("Expected grant")
      const activeAttempt = yield* Schema.decodeUnknownEffect(P.Attempt)(
        yield* callTool(toolkitA, "session_active", { sessionId: sr }),
      )
      expect(activeAttempt.execution.attemptId).toBe(
        claimed.execution.attemptId,
      )
      const control = yield* Schema.decodeUnknownEffect(P.Control)(
        yield* callTool(toolkitA, "session_control", {
          sessionId: sr,
          expectedMachineId: b,
          operationId: "control-r",
          control: { _tag: "Stop", reason: "stop" },
        }),
      )
      expect(control.control._tag).toBe("Stop")
      const deniedResolve = yield* Effect.flip(
        callTool(toolkitB, "session_resolve_stopped", {
          execution: claimed.execution,
          operationId: "resolve-r",
          reason: "confirmed stopped",
        }),
      )
      expect(deniedResolve).toBeInstanceOf(AuthenticationError)
      const resolved = yield* Schema.decodeUnknownEffect(P.Attempt)(
        yield* callTool(toolkitA, "session_resolve_stopped", {
          execution: claimed.execution,
          operationId: "resolve-r",
          reason: "confirmed stopped",
        }),
      )
      expect(resolved.state).toBe("Finished")
    }),
  )
})

it("bounds schedules and timers to the authoritative machine capability", async () => {
  await runWithBase((toolkitFor) =>
    Effect.gen(function* () {
      yield* seedMachines
      const clientA = yield* clientFor([{ _tag: "Executor", machineIds: [a] }])
      const clientB = yield* clientFor([{ _tag: "Executor", machineIds: [b] }])
      const clientAB = yield* clientFor([
        { _tag: "Executor", machineIds: [a, b] },
      ])
      const toolkitA = yield* toolkitFor(callerOf(clientA), clientA)
      const toolkitB = yield* toolkitFor(callerOf(clientB), clientB)
      const toolkitAB = yield* toolkitFor(callerOf(clientAB), clientAB)
      const owner = yield* toolkitFor({ _tag: "Owner" })
      const schedule = (target: P.MachineId, name: string, id: string) => ({
        workspaceId: "ws",
        targetMachineId: target,
        name,
        timezone: "UTC",
        expectedRevision: 0,
        job: {
          name,
          id,
          prompt: "scheduled prompt",
          at: 4_102_444_800_000,
          timezone: "UTC",
          thread: `discord:${name}`,
          enabled: false,
          notify: false,
          failures: 0,
        },
      })
      const savedA = yield* Schema.decodeUnknownEffect(CronModel.CronRecord)(
        yield* callTool(
          toolkitA,
          "schedule_save",
          schedule(a, "job-a", "id-a"),
        ),
      )
      expect(savedA.targetMachineId).toBe(a)
      const deniedSave = yield* Effect.flip(
        callTool(
          toolkitA,
          "schedule_save",
          schedule(b, "job-denied", "id-denied"),
        ),
      )
      expect(deniedSave).toBeInstanceOf(AuthenticationError)
      yield* callTool(owner, "schedule_save", schedule(b, "job-b", "id-b"))

      const listedA = yield* callTool(toolkitA, "schedule_list", {
        workspaceId: "ws",
        limit: 10,
      })
      const pageA = yield* Schema.decodeUnknownEffect(
        Schema.Struct({
          items: Schema.Array(CronModel.CronRecord),
          next: Schema.NullOr(Schema.String),
        }),
      )(listedA)
      expect(pageA.items.map((record) => record.name)).toEqual(["job-a"])
      expect(
        yield* Schema.decodeUnknownEffect(CronModel.CronRecord)(
          yield* callTool(toolkitA, "schedule_get", {
            workspaceId: "ws",
            name: "job-a",
          }),
        ),
      ).toMatchObject({ name: "job-a" })
      const deniedGet = yield* Effect.flip(
        callTool(toolkitA, "schedule_get", {
          workspaceId: "ws",
          name: "job-b",
        }),
      )
      expect(deniedGet).toBeInstanceOf(AuthenticationError)

      const deniedRetarget = yield* Effect.flip(
        callTool(toolkitA, "schedule_retarget", {
          workspaceId: "ws",
          name: "job-a",
          expectedRevision: 1,
          targetMachineId: b,
        }),
      )
      expect(deniedRetarget).toBeInstanceOf(AuthenticationError)
      const retargeted = yield* Schema.decodeUnknownEffect(
        CronModel.CronRecord,
      )(
        yield* callTool(toolkitAB, "schedule_retarget", {
          workspaceId: "ws",
          name: "job-a",
          expectedRevision: 1,
          targetMachineId: b,
        }),
      )
      expect(retargeted.targetMachineId).toBe(b)
      expect(retargeted.revision).toBe(2)
      const deniedRemove = yield* Effect.flip(
        callTool(toolkitA, "schedule_remove", {
          workspaceId: "ws",
          name: "job-a",
          expectedRevision: 2,
        }),
      )
      expect(deniedRemove).toBeInstanceOf(AuthenticationError)
      const removed = yield* Schema.decodeUnknownEffect(CronModel.CronRecord)(
        yield* callTool(toolkitAB, "schedule_remove", {
          workspaceId: "ws",
          name: "job-a",
          expectedRevision: 2,
        }),
      )
      expect(removed.job).toBeNull()
      expect(removed.revision).toBe(3)

      const cron = yield* CronStore
      const racedOperations: ReadonlyArray<
        "schedule_remove" | "schedule_retarget"
      > = ["schedule_remove", "schedule_retarget"]
      for (const operation of racedOperations) {
        const name = `race-${operation}`
        yield* callTool(owner, "schedule_save", schedule(a, name, name))
        const racedStore = CronStore.of({
          ...cron,
          get: Effect.fn("CronRace.get")(function* (
            input: typeof CronModel.Address.Type,
          ) {
            const record = yield* cron.get(input)
            if (record !== null && record.name === name) {
              yield* cron.retarget(CronModel.Actor.make({ _tag: "Owner" }), {
                ...input,
                expectedRevision: record.revision,
                targetMachineId: b,
              })
            }
            return record
          }),
        })
        const racedToolkit = yield* toolkitFor(callerOf(clientA), clientA).pipe(
          Effect.provideService(CronStore, racedStore),
        )
        const input = {
          workspaceId: "ws",
          name,
          expectedRevision: 2,
        }
        const rejected = yield* Effect.flip(
          callTool(
            racedToolkit,
            operation,
            operation === "schedule_remove"
              ? input
              : { ...input, targetMachineId: a },
          ),
        )
        expect(rejected).toBeInstanceOf(CronModel.CronError)
        if (!(rejected instanceof CronModel.CronError)) {
          throw new Error("Expected cron conflict")
        }
        expect(rejected.reason).toBe("conflict")
        const preserved = yield* cron.get({ workspaceId: "ws", name })
        expect(preserved?.targetMachineId).toBe(b)
        expect(preserved?.revision).toBe(2)
        expect(preserved?.job).not.toBeNull()
      }

      const idA = timerId(a, "private", "job")
      const idB = timerId(b, "private", "job")
      const timer = (target: P.MachineId, key: string) => ({
        timerId: timerId(target, "private", "job"),
        operationId: `save-${key}`,
        expectedRevision: 0,
        definition: {
          run: {
            key: `run-${key}`,
            machineId: target,
            plugin: "private",
            thread: `discord:${key}`,
            prompt: "timer prompt",
            label: "timer label",
            mention: null,
          },
          at: 4_102_444_800_000,
          recurrence: null,
        },
      })
      expect(
        yield* Schema.decodeUnknownEffect(Schema.Int)(
          yield* callTool(toolkitA, "timer_save", timer(a, "a")),
        ),
      ).toBe(1)
      yield* callTool(owner, "timer_save", timer(b, "b"))
      const listedTimers = yield* Schema.decodeUnknownEffect(TimerPage)(
        yield* callTool(toolkitA, "timer_list", { after: null, limit: 10 }),
      )
      expect(listedTimers.timers.map((entry) => entry.timerId)).toEqual([idA])
      const deniedInspect = yield* Effect.flip(
        callTool(toolkitA, "timer_inspect", { timerId: idB }),
      )
      expect(deniedInspect).toBeInstanceOf(AuthenticationError)
      const inspected = yield* Schema.decodeUnknownEffect(TimerState)(
        yield* callTool(toolkitA, "timer_inspect", { timerId: idA }),
      )
      expect(inspected.ownerMachineId).toBe(a)

      const spoofedSave = yield* Effect.flip(
        callTool(toolkitA, "timer_save", {
          timerId: idA,
          operationId: "spoof-save",
          expectedRevision: 1,
          definition: {
            ...timer(a, "a").definition,
            run: { ...timer(a, "a").definition.run, machineId: b },
          },
        }),
      )
      expect(spoofedSave).toBeInstanceOf(TimerError)
      const spoofedQueue = yield* Effect.flip(
        callTool(toolkitA, "timer_queue", {
          timerId: idA,
          run: { ...timer(a, "a").definition.run, machineId: b },
        }),
      )
      expect(spoofedQueue).toBeInstanceOf(TimerError)
      const deniedQueue = yield* Effect.flip(
        callTool(toolkitB, "timer_queue", {
          timerId: idA,
          run: timer(a, "a").definition.run,
        }),
      )
      expect(deniedQueue).toBeInstanceOf(AuthenticationError)
      expect(
        yield* Schema.decodeUnknownEffect(Schema.Int)(
          yield* callTool(toolkitA, "timer_cancel", {
            timerId: idA,
            operationId: "cancel-a",
            expectedRevision: 1,
          }),
        ),
      ).toBe(2)
      const cancelled = yield* Schema.decodeUnknownEffect(TimerState)(
        yield* callTool(toolkitA, "timer_inspect", { timerId: idA }),
      )
      expect(cancelled.desired).toBeNull()
    }),
  )
})

it("bounds machine and admin operations to Admin machine grants", async () => {
  await runWithBase((toolkitFor) =>
    Effect.gen(function* () {
      yield* seedMachines
      const clientAdminA = yield* clientFor([
        { _tag: "Admin", machineIds: [a] },
      ])
      const adminA = yield* toolkitFor(callerOf(clientAdminA), clientAdminA)
      const listed = yield* Schema.decodeUnknownEffect(
        Schema.Struct({
          machines: Schema.Array(P.Machine),
          next: Schema.NullOr(P.MachineId),
        }),
      )(yield* callTool(adminA, "machine_list", { after: null, limit: 10 }))
      expect(listed.machines.map((machine) => machine.machineId)).toEqual([a])
      const status = yield* Schema.decodeUnknownEffect(P.Machine)(
        yield* callTool(adminA, "machine_status", { machineId: a }),
      )
      expect(status.machineId).toBe(a)
      const deniedStatus = yield* Effect.flip(
        callTool(adminA, "machine_status", { machineId: b }),
      )
      expect(deniedStatus).toBeInstanceOf(AuthenticationError)
      const deniedRevoke = yield* Effect.flip(
        callTool(adminA, "machine_revoke", { machineId: b }),
      )
      expect(deniedRevoke).toBeInstanceOf(AuthenticationError)

      const policy = yield* Schema.decodeUnknownEffect(ConnectionModel.Policy)(
        yield* callTool(adminA, "connection_policy_configure", {
          workspaceId: "ws",
          connectionId: "discord",
          connectorId: a,
          actorIds: ["owner"],
          expectedRevision: 0,
        }),
      )
      expect(policy.revision).toBe(1)
      const readPolicy = yield* Schema.decodeUnknownEffect(
        ConnectionModel.Policy,
      )(
        yield* callTool(adminA, "connection_policy_read", {
          workspaceId: "ws",
          connectionId: "discord",
          connectorId: a,
        }),
      )
      expect(readPolicy).toEqual(policy)
      const deniedPolicyRead = yield* Effect.flip(
        callTool(adminA, "connection_policy_read", {
          workspaceId: "ws",
          connectionId: "discord",
          connectorId: b,
        }),
      )
      expect(deniedPolicyRead).toBeInstanceOf(AuthenticationError)
      const connectionStore = yield* ConnectionStore
      yield* connectionStore.designate(
        { workspaceId: "ws", connectorId: a },
        { connectionId: "no-policy" },
      )
      expect(
        yield* Schema.decodeUnknownEffect(Schema.Null)(
          yield* callTool(adminA, "connection_policy_read", {
            workspaceId: "ws",
            connectionId: "no-policy",
            connectorId: a,
          }),
        ),
      ).toBeNull()
      const deniedPolicy = yield* Effect.flip(
        callTool(adminA, "connection_policy_configure", {
          workspaceId: "ws",
          connectionId: "other",
          connectorId: b,
          actorIds: ["owner"],
          expectedRevision: 0,
        }),
      )
      expect(deniedPolicy).toBeInstanceOf(AuthenticationError)

      const adminStatus = yield* Schema.decodeUnknownEffect(AdminModel.Status)(
        yield* callTool(adminA, "admin_status", {
          machineId: a,
          timezone: "UTC",
        }),
      )
      expect(adminStatus.recent.today).toBe(0)
      const deniedAdminStatus = yield* Effect.flip(
        callTool(adminA, "admin_status", {
          machineId: b,
          timezone: "UTC",
        }),
      )
      expect(deniedAdminStatus).toBeInstanceOf(AuthenticationError)
      expect(
        yield* Schema.decodeUnknownEffect(AdminModel.Dropped)(
          yield* callTool(adminA, "admin_drop_plugin", {
            machineId: a,
            plugin: "private",
          }),
        ),
      ).toEqual({ keys: null })
      expect(
        yield* Schema.decodeUnknownEffect(AdminModel.Purged)(
          yield* callTool(adminA, "admin_purge_timers", {
            machineId: a,
            plugin: "private",
          }),
        ),
      ).toEqual({ count: 0 })
      expect(
        yield* Schema.decodeUnknownEffect(Schema.Null)(
          yield* callTool(adminA, "admin_forget_connection", {
            machineId: a,
            connection: "discord",
          }),
        ),
      ).toBeNull()
      expect(
        yield* Schema.decodeUnknownEffect(Schema.Null)(
          yield* callTool(adminA, "machine_revoke", { machineId: a }),
        ),
      ).toBeNull()
      const revoked = yield* Schema.decodeUnknownEffect(P.Machine)(
        yield* callTool(adminA, "machine_status", { machineId: a }),
      )
      expect(revoked.revoked).toBe(true)
    }),
  )
})
