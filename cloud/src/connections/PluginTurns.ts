import { and, eq, sql } from "drizzle-orm"
import { Context, Effect, Layer, Schema } from "effect"
import {
  D1ExecutionStore,
  canonical,
  parseJson,
  read,
  retryConflict,
} from "../execution/D1Store.ts"
import {
  ExecutionError,
  ExecutionStorageError,
  type Failure,
} from "../execution/Errors.ts"
import * as P from "../execution/Protocol.ts"
import { Sessions } from "../execution/Services.ts"
import * as T from "../execution/Tables.ts"
import {
  ConnectionOwner,
  ConnectionStore,
  ownedBy,
} from "../persistence/ConnectionStore.ts"
import * as M from "../persistence/Model.ts"
import * as C from "./Model.ts"
import { connectionPolicies } from "./schema.ts"
import * as TimerTargets from "../entities/TimerTargetsD1.ts"
import { D1Binding } from "../storage/D1.ts"
import { cronJobs } from "../cron/schema.ts"
import { initialSnapshot } from "../execution/Snapshot.ts"
import { executionAllowedSql } from "../import/Gate.ts"

export const Target = Schema.Struct({
  ...C.Address.fields,
  threadId: M.Identifier,
  actorId: M.Identifier,
})
export const Operation = Schema.Struct({
  ...Target.fields,
  plugin: M.Identifier,
  operationId: P.OperationId,
})
export const Admit = Schema.Struct({
  ...Operation.fields,
  prompt: Schema.String.check(Schema.isMaxLength(16_384)),
  label: Schema.String.check(Schema.isMaxLength(1_024)),
  mention: Schema.optionalKey(M.Identifier),
})
export const Outcome = Schema.Struct({
  state: Schema.Literals(["Pending", "Running", "Finished", "Cancelled"]),
  outcome: Schema.NullOr(P.TurnOutcome),
})

type Error = M.PersistenceError | Failure
export class PluginTurns extends Context.Service<
  PluginTurns,
  {
    readonly current: (
      machine: P.MachineId,
      input: typeof Target.Type,
    ) => Effect.Effect<P.Session | null, Error>
    readonly ingress: (
      owner: ConnectionOwner,
      input: typeof Target.Type,
    ) => Effect.Effect<P.Session, Error>
    readonly gatewayCurrent: (
      owner: ConnectionOwner,
      input: typeof Target.Type,
    ) => Effect.Effect<P.Session | null, Error>
    readonly resolveCron: (
      machine: P.MachineId,
      input: typeof Target.Type,
      timerName: string,
    ) => Effect.Effect<P.Session, Error>
    readonly resolve: (
      machine: P.MachineId,
      input: typeof Target.Type,
    ) => Effect.Effect<P.Session, Error>
    readonly admit: (
      machine: P.MachineId,
      input: typeof Admit.Type,
    ) => Effect.Effect<P.WorkRequest, Error>
    readonly outcome: (
      machine: P.MachineId,
      input: typeof Operation.Type,
    ) => Effect.Effect<typeof Outcome.Type, Error>
  }
>()("chad/cloud/connections/PluginTurns") {}

const hash = (parts: ReadonlyArray<string>) =>
  Effect.tryPromise({
    try: async () => {
      const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(JSON.stringify(parts)),
      )
      return Array.from(new Uint8Array(digest), (value) =>
        value.toString(16).padStart(2, "0"),
      ).join("")
    },
    catch: () => new M.PersistenceError({ reason: "storage" }),
  })

export const layer = Layer.effect(
  PluginTurns,
  Effect.gen(function* () {
    const store = yield* D1ExecutionStore
    const connections = yield* ConnectionStore
    const sessions = yield* Sessions
    const binding = yield* D1Binding
    const authorize = Effect.fn("PluginTurns.authorize")(function* (
      machineId: P.MachineId,
      input: typeof Target.Type,
    ) {
      const machine = (yield* store.machine(machineId)).safe
      if (machine.revoked)
        return yield* new ExecutionError({ reason: "Forbidden" })
      const owner = yield* TimerTargets.owner(input).pipe(
        Effect.provideService(D1Binding, binding),
      )
      yield* connections.authorize(owner, input.connectionId)
      const policies = yield* read(() =>
        store.db
          .select()
          .from(connectionPolicies)
          .where(
            and(
              eq(connectionPolicies.workspaceId, input.workspaceId),
              eq(connectionPolicies.connectionId, input.connectionId),
            ),
          )
          .limit(1),
      )
      const policy = policies[0]
      if (policy === undefined)
        return yield* new M.PersistenceError({ reason: "forbidden" })
      const actors = yield* M.readJson(
        C.Policy.fields.actorIds,
        policy.actorIds,
      )
      if (!actors.includes(input.actorId))
        return yield* new M.PersistenceError({ reason: "forbidden" })
      return machine
    })
    const locate = Effect.fn("PluginTurns.locate")(function* (
      input: typeof Target.Type,
      owner: ConnectionOwner,
    ) {
      const target = {
        workspaceId: input.workspaceId,
        connectionId: input.connectionId,
        threadId: input.threadId,
        actorId: input.actorId,
      }
      const thread = yield* hash([
        input.workspaceId,
        input.connectionId,
        input.threadId,
      ])
      const active = yield* read(() =>
        store.db
          .select({ sessionId: T.sessions.sessionId })
          .from(T.sessions)
          .where(
            and(
              eq(T.sessions.threadId, `chat-thread:${thread}`),
              eq(T.sessions.ended, false),
            ),
          )
          .limit(1),
      )
      const existing = active[0]
      const anchored = yield* TimerTargets.anchor(target, owner).pipe(
        Effect.provideService(ConnectionStore, connections),
        Effect.provideService(D1Binding, binding),
      )
      let current: P.Session | null
      if (anchored !== null) {
        current = yield* sessions.get(anchored.sessionId)
      } else if (existing === undefined) {
        current = yield* sessions
          .get(yield* M.decode(P.SessionId, `chat-session:${thread}`))
          .pipe(
            Effect.catchTag("ExecutionError", (error) =>
              error.reason === "NotFound"
                ? Effect.succeed(null)
                : Effect.fail(error),
            ),
          )
      } else {
        current = yield* sessions.get(
          yield* M.decode(P.SessionId, existing.sessionId),
        )
      }
      if (current === null) return null
      let followed = 0
      while (current.ended && current.successorId !== null) {
        if (followed++ >= 100)
          return yield* new ExecutionError({ reason: "SessionEnded" })
        current = yield* sessions.get(current.successorId)
      }
      if (current.ended)
        return yield* new ExecutionError({ reason: "SessionEnded" })
      if (anchored !== null && current.threadId !== anchored.threadId)
        return yield* new ExecutionError({ reason: "RequestConflict" })
      return current
    })
    const current = Effect.fn("PluginTurns.current")(function* (
      machineId: P.MachineId,
      input: typeof Target.Type,
    ) {
      yield* authorize(machineId, input)
      const owner = yield* TimerTargets.owner(input).pipe(
        Effect.provideService(D1Binding, binding),
      )
      const session = yield* locate(input, owner)
      if (session !== null && session.machineId !== machineId)
        return yield* new ExecutionError({ reason: "WrongMachine" })
      return session
    })
    const remember = Effect.fnUntraced(function* (
      input: typeof Target.Type,
      session: P.Session,
      owner: ConnectionOwner,
    ) {
      yield* TimerTargets.remember(
        session.machineId,
        {
          workspaceId: input.workspaceId,
          connectionId: input.connectionId,
          threadId: input.threadId,
          actorId: input.actorId,
        },
        session,
        owner,
      ).pipe(
        Effect.provideService(ConnectionStore, connections),
        Effect.provideService(D1Binding, binding),
        Effect.retry({
          times: 3,
          while: (error) => error.reason === "conflict",
        }),
      )
      return session
    })
    const createUnseen = Effect.fn("PluginTurns.createUnseen")(function* (
      machineId: P.MachineId,
      input: typeof Target.Type,
      mode: "Gateway" | "Executor",
      owner: ConnectionOwner,
    ) {
      const policy = yield* read(() =>
        store.db
          .select({ targetMachineId: connectionPolicies.targetMachineId })
          .from(connectionPolicies)
          .where(
            and(
              eq(connectionPolicies.workspaceId, input.workspaceId),
              eq(connectionPolicies.connectionId, input.connectionId),
            ),
          )
          .get(),
      )
      if (policy === undefined)
        return yield* new M.PersistenceError({ reason: "forbidden" })
      const configured = yield* M.decode(
        C.Policy.fields.targetMachineId,
        policy.targetMachineId,
        "corrupt_store",
      )
      const rows = yield* read(() =>
        store.db
          .select({
            machineId: cronJobs.targetMachineId,
          })
          .from(cronJobs)
          .where(
            and(
              eq(cronJobs.workspaceId, input.workspaceId),
              sql`${cronJobs.jobId} IS NOT NULL`,
              sql`json_extract(${cronJobs.job}, '$.thread') = ${`discord:${input.threadId}`}`,
            ),
          )
          .limit(51),
      )
      const targets = new Set(rows.map((row) => row.machineId))
      if (rows.length > 50 || targets.size > 1)
        return yield* new ExecutionError({ reason: "WrongMachine" })
      const targetId = yield* M.decode(
        P.MachineId,
        configured ?? rows[0]?.machineId ?? machineId,
      )
      if (rows.some((row) => row.machineId !== targetId))
        return yield* new ExecutionError({ reason: "WrongMachine" })
      if (mode === "Executor" && targetId !== machineId)
        return yield* new ExecutionError({ reason: "WrongMachine" })
      const thread = yield* hash([
        input.workspaceId,
        input.connectionId,
        input.threadId,
      ])
      const sessionId = yield* M.decode(P.SessionId, `chat-session:${thread}`)
      const threadId = yield* M.decode(P.ThreadId, `chat-thread:${thread}`)
      const connectorId = owner.connectorId
      yield* store.atomic([
        sql`INSERT INTO execution_guards (key, valid)
          VALUES (3, CASE WHEN ${executionAllowedSql} THEN 1 ELSE NULL END)`,
        sql`DELETE FROM execution_guards WHERE key = 3`,
        sql`INSERT INTO execution_guards (key, valid) VALUES (1, CASE WHEN
          EXISTS (SELECT 1 FROM execution_machines WHERE machine_id = ${targetId} AND revoked = 0)
          AND ${ownedBy(owner, input.connectionId)}
          AND EXISTS (SELECT 1 FROM connection_policies, json_each(connection_policies.actor_ids)
            WHERE workspace_id = ${input.workspaceId} AND connection_id = ${input.connectionId}
              AND target_machine_id IS ${configured}
              AND json_each.value = ${input.actorId})
          AND NOT EXISTS (SELECT 1 FROM ${cronJobs}
            WHERE ${cronJobs.workspaceId} = ${input.workspaceId} AND ${cronJobs.jobId} IS NOT NULL
              AND json_extract(${cronJobs.job}, '$.thread') = ${`discord:${input.threadId}`}
              AND ${cronJobs.targetMachineId} <> ${targetId})
          AND (${targetId} = ${connectorId} OR ${targetId} = ${configured} OR EXISTS (SELECT 1 FROM ${cronJobs}
            WHERE ${cronJobs.workspaceId} = ${input.workspaceId} AND ${cronJobs.jobId} IS NOT NULL
              AND json_extract(${cronJobs.job}, '$.thread') = ${`discord:${input.threadId}`}
              AND ${cronJobs.targetMachineId} = ${targetId}))
          THEN 1 ELSE 0 END)`,
        sql`DELETE FROM execution_guards WHERE key = 1`,
        sql`INSERT INTO execution_sessions (session_id,thread_id,machine_id,snapshot)
          VALUES (${sessionId},${threadId},${targetId},${canonical(initialSnapshot())})
          ON CONFLICT DO NOTHING`,
      ])
      const created = yield* locate(input, owner)
      if (created === null)
        return yield* new ExecutionStorageError({ reason: "Unavailable" })
      if (created.machineId !== targetId)
        return yield* new ExecutionError({ reason: "WrongMachine" })
      return yield* remember(input, created, owner)
    }, retryConflict)
    const resolve = Effect.fn("PluginTurns.resolve")(function* (
      machineId: P.MachineId,
      input: typeof Target.Type,
    ) {
      let session = yield* current(machineId, input)
      const owner = yield* TimerTargets.owner(input).pipe(
        Effect.provideService(D1Binding, binding),
      )
      if (session === null) {
        if (owner.connectorId !== machineId || owner.ownershipGeneration !== 1)
          return yield* new ExecutionError({ reason: "Forbidden" })
        session = yield* createUnseen(machineId, input, "Executor", owner)
      }
      return yield* remember(input, session, owner)
    })
    const gatewayCurrent = Effect.fn("PluginTurns.gatewayCurrent")(function* (
      rawOwner: ConnectionOwner,
      input: typeof Target.Type,
    ) {
      const owner = yield* M.decode(ConnectionOwner, rawOwner)
      if (owner.workspaceId !== input.workspaceId)
        return yield* new ExecutionError({ reason: "Forbidden" })
      yield* connections.authorize(owner, input.connectionId)
      yield* authorize(yield* M.decode(P.MachineId, owner.connectorId), input)
      return yield* locate(input, owner)
    })
    const ingress = Effect.fn("PluginTurns.ingress")(function* (
      owner: ConnectionOwner,
      input: typeof Target.Type,
    ) {
      const existing = yield* gatewayCurrent(owner, input)
      if (existing !== null) return yield* remember(input, existing, owner)
      return yield* createUnseen(
        yield* M.decode(P.MachineId, owner.connectorId),
        input,
        "Gateway",
        owner,
      )
    })
    const resolveCron = Effect.fn("PluginTurns.resolveCron")(function* (
      machineId: P.MachineId,
      input: typeof Target.Type,
      timerName: string,
    ) {
      const machine = yield* authorize(machineId, input)
      if (!machine.capabilities.includes("cron"))
        return yield* new ExecutionError({ reason: "Forbidden" })
      const jobs = yield* read(() =>
        store.db
          .select({ name: cronJobs.name })
          .from(cronJobs)
          .where(
            and(
              eq(cronJobs.workspaceId, input.workspaceId),
              eq(cronJobs.targetMachineId, machineId),
              sql`${cronJobs.jobId} IS NOT NULL`,
              sql`${cronJobs.name} || '#' || ${cronJobs.jobId} = ${timerName}`,
              sql`json_extract(${cronJobs.job}, '$.thread') = ${`discord:${input.threadId}`}`,
            ),
          )
          .limit(2),
      )
      if (jobs.length !== 1)
        return yield* new ExecutionError({ reason: "Forbidden" })
      const existing = yield* current(machineId, input)
      const owner = yield* TimerTargets.owner(input).pipe(
        Effect.provideService(D1Binding, binding),
      )
      if (existing !== null) return yield* remember(input, existing, owner)
      return yield* createUnseen(machineId, input, "Executor", owner)
    })
    const key = Effect.fnUntraced(function* (
      machineId: P.MachineId,
      input: typeof Operation.Type,
    ) {
      return yield* M.decode(
        P.RequestKey,
        `plugin-request:${yield* hash([machineId, input.plugin, input.operationId])}`,
      )
    })
    const capability = Effect.fnUntraced(function* (
      machineId: P.MachineId,
      input: typeof Operation.Type,
    ) {
      const machine = yield* authorize(machineId, input)
      if (
        !machine.capabilities.includes(input.plugin) ||
        !machine.readyCapabilities.includes(input.plugin)
      )
        return yield* new ExecutionError({ reason: "UnavailableCapability" })
    })
    const admit = Effect.fn("PluginTurns.admit")(function* (
      machineId: P.MachineId,
      input: typeof Admit.Type,
    ) {
      yield* capability(machineId, input)
      if (input.mention !== undefined)
        yield* authorize(machineId, { ...input, actorId: input.mention })
      const session = yield* resolve(machineId, input)
      const requestKey = yield* key(machineId, input)
      const source = C.ChatSource.make({
        version: 1,
        connection: input.connectionId,
        platform: "discord",
        threadId: input.threadId,
        messageId: input.operationId,
        actorId: input.actorId,
        attachments: [],
      })
      const admission = yield* M.decode(P.AdmitInput, {
        sessionId: session.sessionId,
        expectedMachineId: session.machineId,
        requestKey,
        turnId: requestKey,
        prompt: input.prompt,
        payload: {
          _tag: "Plugin",
          plugin: input.plugin,
          input: {
            label: input.label,
            source,
            ...(input.mention === undefined ? {} : { mention: input.mention }),
          },
        },
      })
      const previous = yield* store
        .request(requestKey)
        .pipe(
          Effect.catchTag("ExecutionError", (error) =>
            error.reason === "NotFound"
              ? Effect.succeed(null)
              : Effect.fail(error),
          ),
        )
      if (previous !== null) {
        const owner = yield* sessions.get(previous.work.sessionId)
        if (
          owner.machineId !== machineId ||
          owner.threadId !== session.threadId ||
          previous.prompt !== input.prompt ||
          canonical(previous.work.payload) !== canonical(admission.payload)
        )
          return yield* new ExecutionError({ reason: "RequestConflict" })
        return previous.work
      }
      return yield* sessions.admit(admission)
    })
    const outcome = Effect.fn("PluginTurns.outcome")(function* (
      machineId: P.MachineId,
      input: typeof Operation.Type,
    ) {
      const targetSession = yield* current(machineId, input)
      if (targetSession === null) {
        const owner = yield* TimerTargets.owner(input).pipe(
          Effect.provideService(D1Binding, binding),
        )
        if (owner.connectorId !== machineId || owner.ownershipGeneration !== 1)
          return yield* new ExecutionError({ reason: "Forbidden" })
      }
      const requestKey = yield* key(machineId, input)
      const saved = yield* store.request(requestKey)
      const session = yield* sessions.get(saved.work.sessionId)
      if (
        targetSession === null ||
        session.machineId !== machineId ||
        session.threadId !== targetSession.threadId ||
        saved.work.payload._tag !== "Plugin" ||
        saved.work.payload.plugin !== input.plugin
      )
        return yield* new ExecutionError({ reason: "Forbidden" })
      let result: typeof P.TurnOutcome.Type | null = null
      if (saved.state === "Finished") {
        const attempts = yield* read(() =>
          store.db
            .select({ outcome: T.attempts.outcome })
            .from(T.attempts)
            .where(
              and(
                eq(T.attempts.requestKey, requestKey),
                eq(T.attempts.state, "Finished"),
              ),
            )
            .limit(2),
        )
        if (
          attempts.length !== 1 ||
          attempts[0]?.outcome === null ||
          attempts[0]?.outcome === undefined
        )
          return yield* new ExecutionError({ reason: "InvalidTransition" })
        result = yield* parseJson(P.TurnOutcome, attempts[0].outcome)
      }
      return yield* M.decode(Outcome, {
        state: saved.state === "Claimed" ? "Running" : saved.state,
        outcome: result,
      })
    })
    return PluginTurns.of({
      current,
      gatewayCurrent,
      ingress,
      resolveCron,
      resolve,
      admit,
      outcome,
    })
  }),
).pipe(Layer.provide(D1ExecutionStore.layer))
