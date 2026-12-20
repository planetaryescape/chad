import { Effect, Schema } from "effect"
import * as M from "../persistence/Model.ts"
import { PluginStore } from "../persistence/PluginStore.ts"
import { ImportInvalid } from "./Envelope.ts"
import { sha256 } from "./Digest.ts"
import type { ImportPlan } from "./Plan.ts"

const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Inventory = Schema.Struct({ sourceStore: M.Identifier, rows: Count })
export const TargetVerification = Schema.Struct({
  sourceDigest: Digest,
  planDigest: Digest,
  operationalTables: Schema.Array(
    Schema.Struct({ table: M.Identifier, rows: Count }),
  ),
})
export type TargetVerification = typeof TargetVerification.Type
const Evidence = Schema.Struct({
  version: Schema.Literal(1),
  state: Schema.Literal("Activated"),
  workspaceId: M.Identifier,
  importId: M.Identifier,
  sourceId: M.Identifier,
  sourceDigest: Digest,
  planDigest: Digest,
  operationalSourceRows: Count,
  verifiedOperationalSourceRows: Count,
  historicalSourceRows: Count,
  tableCount: Count,
  operational: Schema.Array(Inventory),
  historical: Schema.Array(Inventory),
  operationalMigrationComplete: Schema.Boolean,
  archiveVerified: Schema.Literal(true),
  liveHandoverAuthorized: Schema.Literal(false),
})
export const ImportReceipt = Schema.Struct({
  receiptId: Digest,
  ...Evidence.fields,
})
export type ImportReceipt = typeof ImportReceipt.Type
export const ReceiptIdentity = Schema.Struct({
  workspaceId: M.Identifier,
  importId: M.Identifier,
})

const parse = <A>(schema: Schema.ConstraintDecoder<A>, value: unknown) =>
  Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(value).pipe(
    Effect.mapError(() => new ImportInvalid({ reason: "Conflict" })),
  )

const addressOf = Effect.fnUntraced(function* (
  identity: typeof ReceiptIdentity.Type,
) {
  return {
    scope: yield* parse(M.Scope, {
      _tag: "Workspace",
      workspaceId: identity.workspaceId,
    }),
    plugin: "chad.import.staging",
    key: `${yield* sha256(identity.importId)}/receipt`,
  }
})

export const makeReceipt = Effect.fnUntraced(function* (
  plan: ImportPlan,
  rawVerification: unknown,
) {
  const verification = yield* parse(TargetVerification, rawVerification)
  if (
    verification.sourceDigest !== plan.sourceDigest ||
    verification.planDigest !== plan.planDigest ||
    JSON.stringify(verification.operationalTables) !==
      JSON.stringify(plan.operationalTables)
  )
    return yield* new ImportInvalid({ reason: "Conflict" })
  if (!plan.sourceReady || plan.blockers.length > 0) {
    return yield* new ImportInvalid({ reason: "Blocked" })
  }
  const inventory = (tables: ImportPlan["operationalTables"]) =>
    Effect.forEach(tables, (table) =>
      Effect.gen(function* () {
        return {
          sourceStore: `sqlite-table/${yield* sha256(table.table)}`,
          rows: table.rows,
        }
      }),
    )
  const operational = yield* inventory(plan.operationalTables)
  const historical = yield* inventory(plan.historicalTables)
  const operationalSourceRows = operational.reduce(
    (sum, table) => sum + table.rows,
    0,
  )
  const classified = [...plan.operationalTables, ...plan.historicalTables]
  if (
    new Set(classified.map((table) => table.table)).size !==
      plan.envelope.tables.length ||
    new Set(plan.operationalTables.map((table) => table.table)).size !==
      plan.operationalTables.length ||
    new Set(plan.historicalTables.map((table) => table.table)).size !==
      plan.historicalTables.length ||
    plan.envelope.tables.some(
      (table) =>
        !classified.some((entry) => entry.table === table.name) ||
        classified
          .filter((entry) => entry.table === table.name)
          .reduce((sum, entry) => sum + entry.rows, 0) !== table.rowCount,
    )
  )
    return yield* new ImportInvalid({ reason: "Classification" })
  const evidence = yield* parse(Evidence, {
    version: 1,
    state: "Activated",
    workspaceId: plan.settings.workspaceId,
    importId: plan.settings.importId,
    sourceId: plan.settings.sourceId,
    sourceDigest: plan.sourceDigest,
    planDigest: plan.planDigest,
    operationalSourceRows,
    verifiedOperationalSourceRows: operationalSourceRows,
    historicalSourceRows: historical.reduce(
      (sum, table) => sum + table.rows,
      0,
    ),
    tableCount: new Set(classified.map((table) => table.table)).size,
    operational,
    historical,
    operationalMigrationComplete: true,
    archiveVerified: true,
    liveHandoverAuthorized: false,
  })
  return { receiptId: yield* sha256(JSON.stringify(evidence)), ...evidence }
})

export const loadReceipt = Effect.fnUntraced(function* (raw: unknown) {
  const identity = yield* parse(ReceiptIdentity, raw)
  const address = yield* addressOf(identity)
  const store = yield* PluginStore
  const record = yield* store
    .get(address)
    .pipe(Effect.mapError(() => new ImportInvalid({ reason: "Target" })))
  if (!record) return null
  if (record.value?._tag !== "Json")
    return yield* new ImportInvalid({ reason: "Conflict" })
  const receipt = yield* parse(ImportReceipt, record.value.content)
  const { receiptId, ...evidence } = receipt
  if (
    receipt.workspaceId !== identity.workspaceId ||
    receipt.importId !== identity.importId ||
    receiptId !== (yield* sha256(JSON.stringify(evidence))) ||
    receipt.operationalSourceRows !==
      receipt.operational.reduce((sum, table) => sum + table.rows, 0) ||
    receipt.historicalSourceRows !==
      receipt.historical.reduce((sum, table) => sum + table.rows, 0) ||
    receipt.tableCount !==
      new Set(
        [...receipt.operational, ...receipt.historical].map(
          (table) => table.sourceStore,
        ),
      ).size ||
    receipt.verifiedOperationalSourceRows !== receipt.operationalSourceRows ||
    !receipt.operationalMigrationComplete ||
    record.provenance.sourceStore !== "import-activation" ||
    record.provenance.sourceVersion !== receipt.planDigest ||
    record.provenance.importId !== identity.importId ||
    record.provenance.sourceKey !== address.key
  )
    return yield* new ImportInvalid({ reason: "Conflict" })
  return receipt
})

export const saveReceipt = Effect.fnUntraced(function* (
  plan: ImportPlan,
  verification: unknown,
) {
  const receipt = yield* makeReceipt(plan, verification)
  const identity = {
    workspaceId: receipt.workspaceId,
    importId: receipt.importId,
  }
  const existing = yield* loadReceipt(identity)
  if (existing) {
    if (JSON.stringify(existing) !== JSON.stringify(receipt))
      return yield* new ImportInvalid({ reason: "Conflict" })
    return existing
  }
  const address = yield* addressOf(identity)
  const value = yield* parse(Schema.Json, receipt)
  yield* M.encode(value).pipe(
    Effect.mapError(() => new ImportInvalid({ reason: "Limit" })),
  )
  const store = yield* PluginStore
  yield* store
    .compareAndSet({
      ...address,
      expectedRevision: 0,
      value: { _tag: "Json", content: value },
      provenance: {
        sourceStore: "import-activation",
        sourceKey: address.key,
        sourceVersion: receipt.planDigest,
        importId: receipt.importId,
      },
    })
    .pipe(
      Effect.catch(() =>
        Effect.gen(function* () {
          const observed = yield* loadReceipt(identity)
          if (
            !observed ||
            JSON.stringify(observed) !== JSON.stringify(receipt)
          ) {
            return yield* new ImportInvalid({ reason: "Conflict" })
          }
        }),
      ),
    )
  return receipt
})
