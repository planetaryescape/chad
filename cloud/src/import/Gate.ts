import { and, eq, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Context, Effect, Layer, Schema } from "effect"
import * as M from "../persistence/Model.ts"
import { D1Binding } from "../storage/D1.ts"
import { ImportInvalid } from "./Envelope.ts"
import { loadReceipt } from "./Receipt.ts"
import { PluginStore } from "../persistence/PluginStore.ts"
import { importGate } from "./schema.ts"

const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))
export const GateIdentity = Schema.Struct({
  workspaceId: M.Identifier,
  importId: M.Identifier,
  sourceDigest: Digest,
  planDigest: Digest,
})
export type GateIdentity = typeof GateIdentity.Type
export const GateState = Schema.Struct({
  id: Schema.Literal(1),
  ...GateIdentity.fields,
  phase: Schema.Literals(["Staging", "Activating", "CompletePaused", "Open"]),
  revision: M.StoredRevision,
  receiptId: Schema.NullOr(Digest),
})
export type GateState = typeof GateState.Type

export const executionAllowedSql = sql`NOT EXISTS (
  SELECT 1 FROM import_gate WHERE phase <> 'Open'
)`
export const executionGuardSql = sql`INSERT INTO execution_guards (key, valid)
  VALUES (3, CASE WHEN ${executionAllowedSql} THEN 1 ELSE 0 END)`
export const executionGuardCleanupSql = sql`DELETE FROM execution_guards WHERE key = 3`
export const importOwnedSql = (identity: GateIdentity) => sql`EXISTS (
  SELECT 1 FROM import_gate WHERE phase = 'Activating'
    AND workspace_id = ${identity.workspaceId} AND import_id = ${identity.importId}
    AND source_digest = ${identity.sourceDigest} AND plan_digest = ${identity.planDigest}
)`

export class ImportGate extends Context.Service<
  ImportGate,
  {
    readonly status: Effect.Effect<GateState | null, ImportInvalid>
    readonly acquire: (
      identity: GateIdentity,
    ) => Effect.Effect<GateState, ImportInvalid>
    readonly beginActivation: (
      identity: GateIdentity,
    ) => Effect.Effect<GateState, ImportInvalid>
    readonly complete: (
      identity: GateIdentity,
      receiptId: string,
    ) => Effect.Effect<GateState, ImportInvalid>
    readonly release: (
      identity: GateIdentity,
      receiptId: string,
    ) => Effect.Effect<GateState, ImportInvalid>
    readonly executionAllowed: Effect.Effect<boolean, ImportInvalid>
  }
>()("chad/cloud/import/ImportGate") {}

const same = (state: GateState, identity: GateIdentity) =>
  state.workspaceId === identity.workspaceId &&
  state.importId === identity.importId &&
  state.sourceDigest === identity.sourceDigest &&
  state.planDigest === identity.planDigest

const dataVisible = (state: GateState | null) =>
  state === null || state.phase === "Open" || state.phase === "CompletePaused"

const paused = () =>
  Response.json(
    { error: { reason: "import_paused" } },
    {
      status: 503,
      headers: {
        "cache-control": "no-store",
        "retry-after": "5",
        "x-content-type-options": "nosniff",
      },
    },
  )

export const guardApplication = <E, R>(
  request: Request,
  operation: Effect.Effect<Response, E, R>,
) =>
  Effect.gen(function* () {
    const gate = yield* ImportGate
    const before = yield* gate.status
    const machine = request.headers.has("x-chad-machine-id")
    const path = new URL(request.url).pathname
    const heartbeat =
      machine && request.method === "POST" && path === "/api/machines/heartbeat"
    if (heartbeat) return yield* operation
    if (
      !dataVisible(before) ||
      (machine && before?.phase === "CompletePaused")
    ) {
      return paused()
    }
    const result = yield* operation
    const after = yield* gate.status
    if (
      !dataVisible(after) ||
      (before?.revision ?? 0) !== (after?.revision ?? 0) ||
      (machine && after?.phase === "CompletePaused")
    )
      return paused()
    return result
  })

export const gateLayer = Layer.effect(
  ImportGate,
  Effect.gen(function* () {
    const db = drizzle(yield* D1Binding)
    const plugins = yield* PluginStore
    const query = <A>(run: () => Promise<A>) =>
      Effect.tryPromise({
        try: run,
        catch: () => new ImportInvalid({ reason: "Target" }),
      })
    const status = Effect.gen(function* () {
      const rows = yield* query(() =>
        db.select().from(importGate).where(eq(importGate.id, 1)).limit(1),
      )
      if (!rows[0]) return null
      return yield* M.decode(GateState, rows[0]).pipe(
        Effect.mapError(() => new ImportInvalid({ reason: "Conflict" })),
      )
    })
    const owned = Effect.fnUntraced(function* (identity: GateIdentity) {
      const state = yield* status
      if (!state || !same(state, identity))
        return yield* new ImportInvalid({ reason: "Conflict" })
      return state
    })
    const conditions = (identity: GateIdentity) =>
      and(
        eq(importGate.id, 1),
        eq(importGate.workspaceId, identity.workspaceId),
        eq(importGate.importId, identity.importId),
        eq(importGate.sourceDigest, identity.sourceDigest),
        eq(importGate.planDigest, identity.planDigest),
      )
    const acquire = Effect.fnUntraced(function* (raw: GateIdentity) {
      const identity = yield* M.decode(GateIdentity, raw).pipe(
        Effect.mapError(() => new ImportInvalid({ reason: "Envelope" })),
      )
      yield* query(() =>
        db.run(sql`
      INSERT INTO import_gate (id,workspace_id,import_id,source_digest,plan_digest,phase,revision,receipt_id)
      SELECT 1,${identity.workspaceId},${identity.importId},${identity.sourceDigest},${identity.planDigest},'Staging',1,NULL
      WHERE NOT EXISTS (SELECT 1 FROM execution_attempts WHERE state IN ('Running','Interrupted'))
      ON CONFLICT(id) DO UPDATE SET
        workspace_id=excluded.workspace_id,import_id=excluded.import_id,
        source_digest=excluded.source_digest,plan_digest=excluded.plan_digest,
        phase='Staging',revision=import_gate.revision+1,receipt_id=NULL
      WHERE import_gate.phase='Open'
        AND (import_gate.workspace_id<>excluded.workspace_id OR import_gate.import_id<>excluded.import_id
          OR import_gate.source_digest<>excluded.source_digest OR import_gate.plan_digest<>excluded.plan_digest
          OR import_gate.receipt_id IS NULL)
        AND NOT EXISTS (SELECT 1 FROM execution_attempts WHERE state IN ('Running','Interrupted'))
    `),
      )
      const state = yield* status
      if (!state || !same(state, identity))
        return yield* new ImportInvalid({ reason: "DestinationBusy" })
      if (state.phase !== "Open") {
        const active = yield* query(() =>
          db.all(
            sql`SELECT 1 AS active FROM execution_attempts WHERE state IN ('Running','Interrupted') LIMIT 1`,
          ),
        )
        if (active.length > 0)
          return yield* new ImportInvalid({ reason: "DestinationBusy" })
      }
      return state
    })
    const beginActivation = Effect.fnUntraced(function* (
      identity: GateIdentity,
    ) {
      const state = yield* owned(identity)
      if (state.phase !== "Staging") return state
      yield* query(() =>
        db
          .update(importGate)
          .set({
            phase: "Activating",
            revision: state.revision + 1,
          })
          .where(
            and(
              conditions(identity),
              eq(importGate.revision, state.revision),
              eq(importGate.phase, "Staging"),
            ),
          )
          .run(),
      )
      const current = yield* owned(identity)
      if (current.phase === "Staging")
        return yield* new ImportInvalid({ reason: "Conflict" })
      return current
    })
    const verified = Effect.fnUntraced(function* (
      identity: GateIdentity,
      receiptId: string,
    ) {
      const receipt = yield* loadReceipt({
        workspaceId: identity.workspaceId,
        importId: identity.importId,
      }).pipe(Effect.provideService(PluginStore, plugins))
      if (
        !receipt ||
        receipt.receiptId !== receiptId ||
        receipt.sourceDigest !== identity.sourceDigest ||
        receipt.planDigest !== identity.planDigest
      )
        return yield* new ImportInvalid({ reason: "Conflict" })
      return receipt
    })
    const complete = Effect.fnUntraced(function* (
      identity: GateIdentity,
      receiptId: string,
    ) {
      yield* verified(identity, receiptId)
      const state = yield* owned(identity)
      if (state.phase === "CompletePaused" || state.phase === "Open") {
        if (state.receiptId !== receiptId)
          return yield* new ImportInvalid({ reason: "Conflict" })
        return state
      }
      if (state.phase !== "Activating")
        return yield* new ImportInvalid({ reason: "Conflict" })
      yield* query(() =>
        db
          .update(importGate)
          .set({
            phase: "CompletePaused",
            receiptId,
            revision: state.revision + 1,
          })
          .where(
            and(
              conditions(identity),
              eq(importGate.revision, state.revision),
              eq(importGate.phase, "Activating"),
              sql`NOT EXISTS (SELECT 1 FROM execution_attempts WHERE state IN ('Running','Interrupted'))`,
            ),
          )
          .run(),
      )
      const completed = yield* owned(identity)
      if (
        completed.phase !== "CompletePaused" ||
        completed.receiptId !== receiptId
      ) {
        return yield* new ImportInvalid({ reason: "DestinationBusy" })
      }
      return completed
    })
    const release = Effect.fnUntraced(function* (
      identity: GateIdentity,
      receiptId: string,
    ) {
      yield* verified(identity, receiptId)
      const state = yield* owned(identity)
      if (state.phase === "Open" && state.receiptId === receiptId) return state
      if (state.phase !== "CompletePaused" || state.receiptId !== receiptId) {
        return yield* new ImportInvalid({ reason: "Blocked" })
      }
      yield* query(() =>
        db
          .update(importGate)
          .set({
            phase: "Open",
            revision: state.revision + 1,
          })
          .where(
            and(
              conditions(identity),
              eq(importGate.revision, state.revision),
              eq(importGate.phase, "CompletePaused"),
            ),
          )
          .run(),
      )
      const opened = yield* owned(identity)
      if (opened.phase !== "Open")
        return yield* new ImportInvalid({ reason: "Conflict" })
      return opened
    })
    return ImportGate.of({
      status,
      acquire,
      beginActivation,
      complete,
      release,
      executionAllowed: status.pipe(
        Effect.map((state) => state === null || state.phase === "Open"),
      ),
    })
  }),
)
