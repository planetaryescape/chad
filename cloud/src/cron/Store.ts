import {
  and,
  eq,
  exists,
  gt,
  inArray,
  notExists,
  sql,
  type SQL,
} from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Context, Effect, Layer, Schema } from "effect"
import { canonical } from "../execution/D1Store.ts"
import * as P from "../execution/Protocol.ts"
import * as E from "../execution/Tables.ts"
import { executionAllowedSql, GateIdentity } from "../import/Gate.ts"
import { importGate } from "../import/schema.ts"
import * as M from "../persistence/Model.ts"
import { connectionOwners, connectionRecords } from "../persistence/schema.ts"
import { D1Binding } from "../storage/D1.ts"
import * as C from "./Model.ts"
import { cronJobs as jobs } from "./schema.ts"

export class CronThreadAssignment extends Context.Service<
  CronThreadAssignment,
  {
    readonly guard: (input: {
      readonly workspaceId: string
      readonly sourceThread: string
      readonly targetMachineId: P.MachineId
    }) => Effect.Effect<SQL, C.CronError>
  }
>()("chad/cloud/cron/CronThreadAssignment") {}

export class CronStore extends Context.Service<
  CronStore,
  {
    readonly authorize: (actor: C.Actor) => Effect.Effect<void, C.CronError>
    readonly get: (
      input: Schema.Schema.Type<typeof C.Address>,
    ) => Effect.Effect<C.CronRecord | null, C.CronError>
    readonly list: (input: Schema.Schema.Type<typeof C.List>) => Effect.Effect<
      {
        readonly items: ReadonlyArray<C.CronRecord>
        readonly next: string | null
      },
      C.CronError
    >
    readonly save: (
      actor: C.Actor,
      input: Schema.Schema.Type<typeof C.Save>,
    ) => Effect.Effect<C.CronRecord, C.CronError>
    readonly remove: (
      actor: C.Actor,
      input: Schema.Schema.Type<typeof C.Remove>,
    ) => Effect.Effect<C.CronRecord, C.CronError>
    readonly retarget: (
      actor: C.Actor,
      input: Schema.Schema.Type<typeof C.Retarget>,
    ) => Effect.Effect<C.CronRecord, C.CronError>
    readonly canRun: (
      input: Schema.Schema.Type<typeof C.CanRun>,
    ) => Effect.Effect<boolean, C.CronError>
    readonly prepareImport: (
      identity: GateIdentity,
      definition: C.Definition,
    ) => Effect.Effect<void, C.CronError>
    readonly applyImport: (
      identity: GateIdentity,
      definition: C.Definition,
    ) => Effect.Effect<C.CronRecord, C.CronError>
  }
>()("chad/cloud/cron/CronStore") {}

const failure = (
  reason: Schema.Schema.Type<typeof C.CronError.fields.reason>,
) => new C.CronError({ reason })
const decode = <A>(
  schema: Schema.ConstraintDecoder<A>,
  value: unknown,
  stored = false,
) =>
  M.decode(schema, value, stored ? "corrupt_store" : "invalid_input").pipe(
    Effect.mapError(() => failure(stored ? "corrupt_store" : "invalid_input")),
  )
const query = <A>(run: () => Promise<A>) =>
  M.query(run).pipe(Effect.mapError(() => failure("storage")))
const address = (input: Schema.Schema.Type<typeof C.Address>) =>
  and(eq(jobs.workspaceId, input.workspaceId), eq(jobs.name, input.name))
const config = (job: C.Job, timezone: string) => ({
  name: job.name,
  id: job.id,
  prompt: job.prompt,
  thread: job.thread,
  at: job.at ?? null,
  cron: job.cron ?? null,
  timezone: job.timezone ?? timezone,
  notify: job.notify,
  owner: job.owner ?? null,
})
const parseRow = Effect.fn("CronStore.parseRow")(function* (
  row: typeof jobs.$inferSelect,
) {
  const job = yield* M.readJson(Schema.NullOr(C.Job), row.job).pipe(
    Effect.mapError(() => failure("corrupt_store")),
  )
  const record = yield* decode(
    C.CronRecord,
    {
      version: 1,
      workspaceId: row.workspaceId,
      name: row.name,
      revision: row.revision,
      targetMachineId: row.targetMachineId,
      timezone: row.timezone,
      job,
    },
    true,
  )
  if (
    (job === null && (row.jobId !== null || row.enabled)) ||
    (job !== null &&
      (job.name !== row.name ||
        job.id !== row.jobId ||
        job.enabled !== row.enabled ||
        (job.timezone !== undefined && job.timezone !== row.timezone)))
  )
    return yield* failure("corrupt_store")
  return record
})

export const layer = Layer.effect(
  CronStore,
  Effect.gen(function* () {
    const db = drizzle(yield* D1Binding)
    const threads = yield* CronThreadAssignment
    const machineExists = (machineId: P.MachineId) =>
      exists(
        db
          .select({ id: E.machines.machineId })
          .from(E.machines)
          .where(
            and(
              eq(E.machines.machineId, machineId),
              eq(E.machines.revoked, false),
            ),
          ),
      )
    const actorGuard = (actor: C.Actor): SQL => {
      if (actor._tag === "Owner") return sql`1`
      const registered = exists(
        db
          .select({ id: E.machines.machineId })
          .from(E.machines)
          .where(
            and(
              eq(E.machines.machineId, actor.machineId),
              eq(E.machines.revoked, false),
              sql`EXISTS (SELECT 1 FROM json_each(${E.machines.capabilities}) WHERE value = 'cron')`,
              actor._tag === "Interactive"
                ? eq(
                    E.machines.incarnationId,
                    actor.execution.machine.incarnationId,
                  )
                : undefined,
            ),
          ),
      )
      if (actor._tag === "Background") return registered
      const ref = actor.execution
      return sql`${registered} AND ${exists(
        db
          .select({ id: E.attempts.attemptId })
          .from(E.attempts)
          .innerJoin(E.sessions, eq(E.sessions.sessionId, E.attempts.sessionId))
          .where(
            and(
              eq(E.attempts.attemptId, ref.attemptId),
              eq(E.attempts.sessionId, ref.sessionId),
              eq(E.attempts.requestKey, ref.requestKey),
              eq(E.attempts.turnId, ref.turnId),
              eq(E.attempts.machineId, actor.machineId),
              eq(E.attempts.incarnationId, ref.machine.incarnationId),
              eq(E.attempts.state, "Running"),
              eq(E.sessions.ended, false),
              eq(E.sessions.machineId, actor.machineId),
            ),
          ),
      )}`
    }
    const authorize = Effect.fn("CronStore.authorize")(function* (
      raw: C.Actor,
    ) {
      const actor = yield* decode(C.Actor, raw)
      if (actor._tag === "Owner") return
      if (
        actor._tag === "Interactive" &&
        actor.execution.machine.machineId !== actor.machineId
      )
        return yield* failure("forbidden")
      const rows = yield* query(() =>
        db
          .select({ id: E.machines.machineId })
          .from(E.machines)
          .where(
            and(
              eq(E.machines.machineId, actor.machineId),
              actorGuard(actor),
              executionAllowedSql,
            ),
          )
          .limit(1),
      )
      if (rows.length === 0) return yield* failure("forbidden")
    })
    const get = Effect.fn("CronStore.get")(function* (
      raw: Schema.Schema.Type<typeof C.Address>,
    ) {
      const input = yield* decode(C.Address, raw)
      const rows = yield* query(() =>
        db.select().from(jobs).where(address(input)).limit(1),
      )
      return rows[0] === undefined ? null : yield* parseRow(rows[0])
    })
    const required = Effect.fn("CronStore.required")(function* (
      input: Schema.Schema.Type<typeof C.Address>,
    ) {
      const before = yield* get({
        workspaceId: input.workspaceId,
        name: input.name,
      })
      if (before === null || before.job === null)
        return yield* failure("not_found")
      return before
    })
    const threadGuard = Effect.fn("CronStore.threadGuard")(function* (
      definition: C.Definition,
    ) {
      const condition = yield* threads.guard({
        workspaceId: definition.workspaceId,
        sourceThread: definition.job.thread,
        targetMachineId: definition.targetMachineId,
      })
      const target = yield* query(() =>
        db
          .select({ id: E.machines.machineId })
          .from(E.machines)
          .where(
            and(
              eq(E.machines.machineId, definition.targetMachineId),
              eq(E.machines.revoked, false),
            ),
          )
          .limit(1),
      )
      if (target.length === 0) return yield* failure("not_found")
      const allowed = yield* query(() =>
        db
          .select({ id: E.machines.machineId })
          .from(E.machines)
          .where(
            and(
              eq(E.machines.machineId, definition.targetMachineId),
              condition,
            ),
          )
          .limit(1),
      )
      if (allowed.length === 0)
        return yield* failure("session_assignment_required")
      return condition
    })
    const write = Effect.fn("CronStore.write")(function* (
      before: C.CronRecord | null,
      after: C.CronRecord,
      condition: SQL,
    ) {
      const record = yield* decode(C.CronRecord, after)
      const encoded = yield* M.encode(record.job).pipe(
        Effect.mapError(() => failure("invalid_input")),
      )
      const data = {
        workspaceId: record.workspaceId,
        name: record.name,
        jobId: record.job?.id ?? null,
        targetMachineId: record.targetMachineId,
        timezone: record.timezone,
        revision: record.revision,
        enabled: record.job?.enabled ?? false,
        job: encoded,
      }
      const rows = yield* query(() => {
        if (before === null)
          return db
            .insert(jobs)
            .select(
              db
                .select({
                  workspaceId: sql<string>`${record.workspaceId}`.as(
                    "workspace_id",
                  ),
                  name: sql<string>`${record.name}`.as("name"),
                  jobId: sql<string | null>`${data.jobId}`.as("job_id"),
                  targetMachineId: E.machines.machineId,
                  timezone: sql<string>`${record.timezone}`.as("timezone"),
                  revision: sql<number>`${record.revision}`.as("revision"),
                  enabled: sql<boolean>`${data.enabled ? 1 : 0}`.as("enabled"),
                  job: sql<string>`${encoded}`.as("job"),
                })
                .from(E.machines)
                .where(
                  and(
                    eq(E.machines.machineId, record.targetMachineId),
                    eq(E.machines.revoked, false),
                    condition,
                  ),
                ),
            )
            .onConflictDoNothing()
            .returning()
        return db
          .update(jobs)
          .set(data)
          .where(
            and(address(before), eq(jobs.revision, before.revision), condition),
          )
          .returning()
      })
      if (rows[0] === undefined) return yield* failure("conflict")
      return yield* parseRow(rows[0])
    })
    const save = Effect.fn("CronStore.save")(function* (
      rawActor: C.Actor,
      raw: Schema.Schema.Type<typeof C.Save>,
    ) {
      const actor = yield* decode(C.Actor, rawActor)
      const input = yield* decode(C.Save, raw)
      yield* authorize(actor)
      if (
        input.name !== input.job.name ||
        (input.job.timezone !== undefined &&
          input.job.timezone !== input.timezone)
      )
        return yield* failure("invalid_input")
      const before = yield* get({
        workspaceId: input.workspaceId,
        name: input.name,
      })
      if ((before?.revision ?? 0) !== input.expectedRevision)
        return yield* failure("conflict")
      const job =
        input.job.announcements === undefined &&
        before?.job?.announcements !== undefined
          ? { ...input.job, announcements: before.job.announcements }
          : input.job
      for (const pending of before?.job?.announcements ?? []) {
        const next = job.announcements?.find(
          (event) => event.eventId === pending.eventId,
        )
        if (next !== undefined && canonical(next) !== canonical(pending))
          return yield* failure("conflict")
      }
      if (
        before?.job !== null &&
        before?.job !== undefined &&
        (before.targetMachineId !== input.targetMachineId ||
          before.job.id !== input.job.id)
      )
        return yield* failure("conflict")
      if (actor._tag !== "Owner" && input.targetMachineId !== actor.machineId)
        return yield* failure("forbidden")
      if (actor._tag === "Background") {
        if (
          !before?.job ||
          before.targetMachineId !== actor.machineId ||
          canonical(config(before.job, before.timezone)) !==
            canonical(config(input.job, input.timezone)) ||
          (!before.job.enabled && input.job.enabled)
        )
          return yield* failure("forbidden")
      }
      const definition = {
        workspaceId: input.workspaceId,
        targetMachineId: input.targetMachineId,
        timezone: input.timezone,
        job: input.job,
      }
      const assigned =
        before?.job === null ||
        before?.job === undefined ||
        input.job.enabled ||
        before.job.thread !== input.job.thread
          ? yield* threadGuard(definition)
          : sql`1`
      return yield* write(
        before,
        {
          version: 1,
          workspaceId: input.workspaceId,
          name: input.name,
          revision: input.expectedRevision + 1,
          targetMachineId: input.targetMachineId,
          timezone: input.timezone,
          job,
        },
        sql`${executionAllowedSql} AND ${actorGuard(actor)} AND ${machineExists(input.targetMachineId)} AND ${assigned}`,
      )
    })
    const remove = Effect.fn("CronStore.remove")(function* (
      rawActor: C.Actor,
      raw: Schema.Schema.Type<typeof C.Remove>,
    ) {
      const actor = yield* decode(C.Actor, rawActor)
      const input = yield* decode(C.Remove, raw)
      yield* authorize(actor)
      const before = yield* required(input)
      if (input.expectedRevision !== before.revision)
        return yield* failure("conflict")
      if (
        actor._tag === "Background" ||
        (actor._tag !== "Owner" && before.targetMachineId !== actor.machineId)
      )
        return yield* failure("forbidden")
      if ((before.job?.announcements?.length ?? 0) > 0)
        return yield* failure("busy")
      return yield* write(
        before,
        { ...before, revision: before.revision + 1, job: null },
        sql`${executionAllowedSql} AND ${actorGuard(actor)}`,
      )
    })
    const mapping = (workspaceId: string) =>
      and(
        eq(connectionRecords.workspaceId, workspaceId),
        eq(
          connectionRecords.shardId,
          sql`'timer-target/' || ${E.sessions.threadId}`,
        ),
        sql`json_extract(${connectionRecords.resume}, '$.content.canonicalThreadId') = ${E.sessions.threadId}`,
        sql`json_extract(${connectionRecords.resume}, '$.content.target.workspaceId') = ${workspaceId}`,
        sql`json_extract(${connectionRecords.resume}, '$.content.target.connectionId') = ${connectionRecords.connectionId}`,
      )
    const activeWork = (before: C.CronRecord) => {
      const identity = and(
        sql`json_extract(${E.requests.payload}, '$._tag') = 'Plugin'`,
        sql`json_extract(${E.requests.payload}, '$.plugin') = 'cron'`,
        sql`json_extract(${E.requests.payload}, '$.input.label') = ${before.name}`,
        sql`json_extract(${E.requests.payload}, '$.input.name') = ${`${before.name}#${before.job?.id}`}`,
      )
      const pending = db
        .select({ key: E.requests.requestKey })
        .from(E.requests)
        .innerJoin(E.sessions, eq(E.sessions.sessionId, E.requests.sessionId))
        .innerJoin(connectionRecords, mapping(before.workspaceId))
        .innerJoin(
          connectionOwners,
          and(
            eq(connectionOwners.workspaceId, connectionRecords.workspaceId),
            eq(connectionOwners.connectionId, connectionRecords.connectionId),
            eq(connectionOwners.connectorId, connectionRecords.connectorId),
          ),
        )
        .where(and(identity, inArray(E.requests.state, ["Pending", "Claimed"])))
      const active = db
        .select({ key: E.attempts.attemptId })
        .from(E.attempts)
        .innerJoin(E.requests, eq(E.requests.requestKey, E.attempts.requestKey))
        .innerJoin(E.sessions, eq(E.sessions.sessionId, E.attempts.sessionId))
        .innerJoin(connectionRecords, mapping(before.workspaceId))
        .innerJoin(
          connectionOwners,
          and(
            eq(connectionOwners.workspaceId, connectionRecords.workspaceId),
            eq(connectionOwners.connectionId, connectionRecords.connectionId),
            eq(connectionOwners.connectorId, connectionRecords.connectorId),
          ),
        )
        .where(
          and(identity, inArray(E.attempts.state, ["Running", "Interrupted"])),
        )
      return sql`${notExists(pending)} AND ${notExists(active)}`
    }
    const retarget = Effect.fn("CronStore.retarget")(function* (
      rawActor: C.Actor,
      raw: Schema.Schema.Type<typeof C.Retarget>,
    ) {
      const actor = yield* decode(C.Actor, rawActor)
      if (actor._tag !== "Owner") return yield* failure("forbidden")
      const input = yield* decode(C.Retarget, raw)
      const before = yield* required(input)
      if (input.expectedRevision !== before.revision)
        return yield* failure("conflict")
      if (before.targetMachineId === input.targetMachineId) return before
      if (before.job?.enabled) return yield* failure("busy")
      if ((before.job?.announcements?.length ?? 0) > 0)
        return yield* failure("busy")
      if (!before.job) return yield* failure("not_found")
      const assigned = yield* threadGuard({
        workspaceId: input.workspaceId,
        targetMachineId: input.targetMachineId,
        timezone: before.timezone,
        job: before.job,
      })
      return yield* write(
        before,
        {
          ...before,
          targetMachineId: input.targetMachineId,
          revision: before.revision + 1,
        },
        sql`${executionAllowedSql} AND ${machineExists(input.targetMachineId)} AND ${assigned}
      AND ${jobs.enabled} = 0 AND ${activeWork(before)}`,
      )
    })
    const list = Effect.fn("CronStore.list")(function* (
      raw: Schema.Schema.Type<typeof C.List>,
    ) {
      const input = yield* decode(C.List, raw)
      const rows = yield* query(() =>
        db
          .select()
          .from(jobs)
          .where(
            and(
              eq(jobs.workspaceId, input.workspaceId),
              input.targetMachineId === undefined
                ? undefined
                : eq(jobs.targetMachineId, input.targetMachineId),
              input.after === undefined
                ? undefined
                : gt(jobs.name, input.after),
            ),
          )
          .orderBy(jobs.name)
          .limit(input.limit + 1),
      )
      const items: C.CronRecord[] = []
      let bytes = 0
      for (const row of rows.slice(0, input.limit)) {
        const record = yield* parseRow(row)
        const size = new TextEncoder().encode(JSON.stringify(record)).length
        if (items.length > 0 && bytes + size > 512 * 1024) break
        items.push(record)
        bytes += size
      }
      const last = items.at(-1)
      return {
        items,
        next:
          rows.length > items.length && last !== undefined ? last.name : null,
      }
    })
    const canRun = Effect.fn("CronStore.canRun")(function* (
      raw: Schema.Schema.Type<typeof C.CanRun>,
    ) {
      const input = yield* decode(C.CanRun, raw)
      const record = yield* get({
        workspaceId: input.workspaceId,
        name: input.name,
      })
      return (
        record !== null &&
        record.job !== null &&
        record.job.id === input.jobId &&
        record.targetMachineId === input.targetMachineId &&
        (!input.requireEnabled || record.job.enabled)
      )
    })
    const gate = (
      identity: GateIdentity,
      phases: ReadonlyArray<"Staging" | "Activating">,
    ) =>
      exists(
        db
          .select({ id: importGate.id })
          .from(importGate)
          .where(
            and(
              eq(importGate.id, 1),
              eq(importGate.workspaceId, identity.workspaceId),
              eq(importGate.importId, identity.importId),
              eq(importGate.sourceDigest, identity.sourceDigest),
              eq(importGate.planDigest, identity.planDigest),
              inArray(importGate.phase, phases),
            ),
          ),
      )
    const prepareImport = Effect.fn("CronStore.prepareImport")(function* (
      rawIdentity: GateIdentity,
      raw: C.Definition,
    ) {
      const identity = yield* decode(GateIdentity, rawIdentity)
      const definition = yield* decode(C.Definition, raw)
      if (
        definition.workspaceId !== identity.workspaceId ||
        (definition.job.timezone !== undefined &&
          definition.job.timezone !== definition.timezone)
      )
        return yield* failure("invalid_input")
      yield* M.encode(definition.job).pipe(
        Effect.mapError(() => failure("invalid_input")),
      )
      const rows = yield* query(() =>
        db
          .select({ id: importGate.id })
          .from(importGate)
          .where(gate(identity, ["Staging", "Activating"]))
          .limit(1),
      )
      if (rows.length === 0) return yield* failure("forbidden")
      yield* threadGuard(definition)
      const before = yield* get({
        workspaceId: definition.workspaceId,
        name: definition.job.name,
      })
      if (
        before !== null &&
        (before.targetMachineId !== definition.targetMachineId ||
          before.timezone !== definition.timezone ||
          canonical(before.job) !== canonical(definition.job))
      )
        return yield* failure("conflict")
    })
    const applyImport = Effect.fn("CronStore.applyImport")(function* (
      rawIdentity: GateIdentity,
      raw: C.Definition,
    ) {
      const identity = yield* decode(GateIdentity, rawIdentity)
      const definition = yield* decode(C.Definition, raw)
      yield* prepareImport(identity, definition)
      const before = yield* get({
        workspaceId: definition.workspaceId,
        name: definition.job.name,
      })
      if (before !== null) {
        const allowed = yield* query(() =>
          db
            .select({ id: importGate.id })
            .from(importGate)
            .where(gate(identity, ["Activating"]))
            .limit(1),
        )
        if (allowed.length === 0) return yield* failure("forbidden")
        return before
      }
      const assigned = yield* threadGuard(definition)
      return yield* write(
        null,
        {
          version: 1,
          workspaceId: definition.workspaceId,
          name: definition.job.name,
          revision: 1,
          targetMachineId: definition.targetMachineId,
          timezone: definition.timezone,
          job: definition.job,
        },
        sql`${gate(identity, ["Activating"])} AND ${machineExists(definition.targetMachineId)} AND ${assigned}`,
      )
    })
    return CronStore.of({
      authorize,
      get,
      list,
      save,
      remove,
      retarget,
      canRun,
      prepareImport,
      applyImport,
    })
  }),
)
