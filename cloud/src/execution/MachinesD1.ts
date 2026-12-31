import { and, asc, eq, gt, sql } from "drizzle-orm"
import { Effect, Layer, Redacted, Schema } from "effect"
import {
  D1ExecutionStore,
  canonical,
  parse,
  parseJson,
  read,
  retryConflict,
} from "./D1Store.js"
import { ExecutionError } from "./Errors.js"
import * as P from "./Protocol.js"
import { Machines } from "./Services.js"
import * as T from "./Tables.js"

export const machinesD1Layer = Layer.effect(
  Machines,
  Effect.gen(function* () {
    const store = yield* D1ExecutionStore
    const { db } = store

    const register = Effect.fn("Machines.register")(function* (
      input: P.RegisterMachineInput,
    ) {
      const now = yield* store.runtime.now
      yield* read(() =>
        db
          .insert(T.machines)
          .values({
            ...input,
            capabilities: canonical(input.capabilities),
            presence: "ContactLost",
            lastSeenAt: now,
          })
          .onConflictDoNothing(),
      )
      const saved = yield* store.machine(input.machineId)
      if (
        saved.credentialHash !== input.credentialHash ||
        saved.safe.name !== input.name ||
        canonical(saved.safe.capabilities) !== canonical(input.capabilities)
      ) {
        return yield* new ExecutionError({ reason: "RequestConflict" })
      }
      return saved.safe
    })

    const credentialVerifier = Effect.fn("Machines.credentialVerifier")(
      function* (machineId: P.MachineId) {
        const record = yield* store.machine(machineId)
        return {
          credentialHash: Redacted.make(record.credentialHash),
          revoked: record.safe.revoked,
        }
      },
    )

    const connect = Effect.fn("Machines.connect")(function* (
      principal: P.MachineId,
      input: P.ConnectInput,
    ) {
      if (principal !== input.machineId)
        return yield* new ExecutionError({ reason: "WrongMachine" })
      const current = (yield* store.machine(principal)).safe
      if (current.revoked)
        return yield* new ExecutionError({ reason: "Forbidden" })
      const known = yield* read(() =>
        db
          .select()
          .from(T.incarnations)
          .where(
            and(
              eq(T.incarnations.machineId, principal),
              eq(T.incarnations.incarnationId, input.incarnationId),
            ),
          )
          .limit(1),
      )
      if (known.length > 0 && current.incarnationId !== input.incarnationId) {
        return yield* new ExecutionError({ reason: "StaleIncarnation" })
      }
      const now = yield* store.runtime.now
      yield* store.atomic([
        sql`INSERT INTO execution_guards (key,valid) VALUES (2, CASE WHEN EXISTS (
        SELECT 1 FROM execution_machines WHERE machine_id = ${principal}
        AND revision = ${current.revision} AND revoked = 0
      ) THEN 1 ELSE 0 END)`,
        sql`DELETE FROM execution_guards WHERE key = 2`,
        sql`INSERT INTO execution_incarnations (machine_id,incarnation_id)
        VALUES (${principal},${input.incarnationId}) ON CONFLICT DO NOTHING`,
        sql`UPDATE execution_machines SET incarnation_id = ${input.incarnationId}, presence = 'Connected',
        ready_capabilities = ${canonical(current.incarnationId === input.incarnationId ? current.readyCapabilities : [])},
        last_seen_at = ${Math.max(current.lastSeenAt, now)}, revision = ${current.revision + 1}
        WHERE machine_id = ${principal}`,
      ])
      return P.ConnectResult.make({
        machine: { machineId: principal, incarnationId: input.incarnationId },
        protocolVersion: 1,
      })
    }, retryConflict)

    const updatePresence = Effect.fn("Machines.updatePresence")(function* (
      identity: P.MachineIdentity,
      presence: "Connected" | "ContactLost",
    ) {
      const current = yield* store.authorize(identity.machineId, identity)
      const now = yield* store.runtime.now
      const rows = yield* read(() =>
        db
          .update(T.machines)
          .set({
            presence,
            lastSeenAt: Math.max(current.lastSeenAt, now),
            revision: current.revision + 1,
          })
          .where(
            and(
              eq(T.machines.machineId, identity.machineId),
              eq(T.machines.revision, current.revision),
            ),
          )
          .returning(),
      )
      if (rows[0] === undefined)
        return yield* new ExecutionError({ reason: "RevisionConflict" })
      return yield* parse(P.Machine, {
        ...rows[0],
        capabilities: current.capabilities,
        readyCapabilities: current.readyCapabilities,
      })
    })

    const heartbeat = Effect.fn("Machines.heartbeat")(function* (
      principal: P.MachineId,
      identity: P.MachineIdentity,
    ) {
      if (principal !== identity.machineId)
        return yield* new ExecutionError({ reason: "WrongMachine" })
      return yield* updatePresence(identity, "Connected")
    })

    const contactLost = Effect.fn("Machines.contactLost")(function* (
      identity: P.MachineIdentity,
    ) {
      const current = (yield* store.machine(identity.machineId)).safe
      if (current.incarnationId !== identity.incarnationId)
        return yield* new ExecutionError({ reason: "StaleIncarnation" })
      const rows = yield* read(() =>
        db
          .update(T.machines)
          .set({ presence: "ContactLost", revision: current.revision + 1 })
          .where(
            and(
              eq(T.machines.machineId, identity.machineId),
              eq(T.machines.revision, current.revision),
            ),
          )
          .returning(),
      )
      if (rows[0] === undefined)
        return yield* new ExecutionError({ reason: "RevisionConflict" })
      return (yield* store.machine(identity.machineId)).safe
    }, retryConflict)

    const setDraining = Effect.fn("Machines.setDraining")(function* (
      input: P.SetDrainingInput,
    ) {
      const current = (yield* store.machine(input.machineId)).safe
      if (current.revoked)
        return yield* new ExecutionError({ reason: "Forbidden" })
      if (current.revision !== input.expectedRevision)
        return yield* new ExecutionError({ reason: "RevisionConflict" })
      const rows = yield* read(() =>
        db
          .update(T.machines)
          .set({
            draining: input.draining,
            revision: sql`${T.machines.revision} + 1`,
          })
          .where(
            and(
              eq(T.machines.machineId, input.machineId),
              eq(T.machines.revision, input.expectedRevision),
              eq(T.machines.revoked, false),
            ),
          )
          .returning(),
      )
      if (rows[0] === undefined)
        return yield* new ExecutionError({ reason: "RevisionConflict" })
      return yield* parse(P.Machine, {
        ...rows[0],
        capabilities: current.capabilities,
        readyCapabilities: current.readyCapabilities,
      })
    })

    const revoke = Effect.fn("Machines.revoke")(function* (
      machineId: P.MachineId,
    ) {
      yield* store.machine(machineId)
      const now = yield* store.runtime.now
      yield* store.atomic([
        sql`UPDATE execution_machines SET revoked = 1,
          presence = CASE WHEN EXISTS (SELECT 1 FROM worker_pairs WHERE machine_id = ${machineId} AND state = 'Collected' AND connector IS NOT NULL) THEN 'ContactLost' ELSE presence END,
          revision = revision + 1 WHERE machine_id = ${machineId}`,
        sql`UPDATE client_credentials SET revoked = 1, revoked_at = ${now}, updated_at = ${now}, revision = revision + 1
          WHERE revoked = 0 AND EXISTS (SELECT 1 FROM json_each(grants))
          AND NOT EXISTS (SELECT 1 FROM json_each(grants) WHERE json_extract(value, '$._tag') IS NOT 'Connector' OR json_extract(value, '$.connectorId') IS NOT ${machineId})`,
      ])
    })

    const reportCapabilities = Effect.fn("Machines.reportCapabilities")(
      function* (principal: P.MachineId, input: P.ReportCapabilitiesInput) {
        const current = yield* store.authorize(principal, input)
        const now = yield* store.runtime.now
        const rows = yield* read(() =>
          db
            .update(T.machines)
            .set({
              readyCapabilities: canonical(input.capabilities),
              lastSeenAt: Math.max(current.lastSeenAt, now),
              presence: "Connected",
              revision: current.revision + 1,
            })
            .where(
              and(
                eq(T.machines.machineId, principal),
                eq(T.machines.revision, current.revision),
              ),
            )
            .returning(),
        )
        if (rows[0] === undefined)
          return yield* new ExecutionError({ reason: "RevisionConflict" })
        return yield* parse(P.Machine, {
          ...rows[0],
          capabilities: current.capabilities,
          readyCapabilities: input.capabilities,
        })
      },
      retryConflict,
    )

    const list = Effect.fn("Machines.list")(function* (input: {
      readonly after: P.MachineId | null
      readonly limit: number
    }) {
      const limit = yield* Schema.decodeUnknownEffect(P.PageSize)(
        input.limit,
      ).pipe(
        Effect.mapError(() => new ExecutionError({ reason: "InvalidInput" })),
      )
      const rows = yield* read(() =>
        db
          .select({
            machineId: T.machines.machineId,
            name: T.machines.name,
            role: sql<string>`CASE WHEN EXISTS (SELECT 1 FROM worker_pairs WHERE worker_pairs.machine_id = execution_machines.machine_id AND worker_pairs.state = 'Collected' AND worker_pairs.connector IS NOT NULL) THEN 'Connector' ELSE 'Executor' END`,
            capabilities: T.machines.capabilities,
            readyCapabilities: T.machines.readyCapabilities,
            incarnationId: T.machines.incarnationId,
            revoked: T.machines.revoked,
            draining: T.machines.draining,
            presence: T.machines.presence,
            lastSeenAt: T.machines.lastSeenAt,
            revision: T.machines.revision,
          })
          .from(T.machines)
          .where(
            input.after === null
              ? undefined
              : gt(T.machines.machineId, input.after),
          )
          .orderBy(asc(T.machines.machineId))
          .limit(limit + 1),
      )
      const items = yield* Effect.forEach(
        rows.slice(0, limit),
        Effect.fnUntraced(function* (row) {
          const capabilities = yield* parseJson(
            P.Capabilities,
            row.capabilities,
          )
          const readyCapabilities = yield* parseJson(
            P.Capabilities,
            row.readyCapabilities,
          )
          return yield* parse(P.Machine, {
            ...row,
            capabilities,
            readyCapabilities,
          })
        }),
      )
      let next: P.MachineId | null = null
      if (rows.length > limit) next = items.at(-1)?.machineId ?? null
      return { machines: items, next }
    })

    return Machines.of({
      reportCapabilities,
      register,
      credentialVerifier,
      connect,
      heartbeat,
      contactLost,
      setDraining,
      revoke,
      list,
    })
  }),
)
