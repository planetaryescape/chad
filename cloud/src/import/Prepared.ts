import { and, count, eq, inArray, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Context, Effect, Layer, Schema } from "effect"
import * as T from "../execution/Tables.ts"
import * as M from "../persistence/Model.ts"
import { PluginStore } from "../persistence/PluginStore.ts"
import { D1Binding } from "../storage/D1.ts"
import { sha256 } from "./Digest.ts"
import { ExportEnvelope, ImportInvalid } from "./Envelope.ts"
import {
  buildPreparedExecutionOperations,
  ExecutionTargets,
  PreparedExecutionOperation,
} from "./ExecutionTargets.ts"
import { GateIdentity, ImportGate } from "./Gate.ts"
import {
  ApplicationSliceBytes,
  makePagedProtocol,
  type PagedManifest,
} from "./Paged.ts"
import { ImportSettings, planImport } from "./Plan.ts"
import { nativeApplicationTargetCount } from "./NativeTargets.ts"
import { ImportReceipt, loadReceipt } from "./Receipt.ts"
import { ApplicationImportTargets, ImportAuthorization } from "./Writer.ts"
import { sourceReceipts, sourceUpdates } from "./execution-schema.ts"

const executionTables = [
  "sessions",
  "session_messages",
  "turns",
  "steers",
  "prompts",
  "commands",
  "session_updates",
]
const ApplicationApply = Schema.Struct({
  _tag: Schema.Literal("ApplicationApply"),
  cursor: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(0),
    Schema.makeFilter((cursor) => cursor % 32 === 0),
  ),
})
export const PreparedOperation = Schema.Union([
  PreparedExecutionOperation,
  ApplicationApply,
])
export const preparedProtocol = makePagedProtocol(
  PreparedOperation,
  (operation) => ("_tag" in operation ? 32 : 1),
)
const ApplicationSlice = Schema.Struct({
  fullSourceDigest: GateIdentity.fields.sourceDigest,
  normalizedPlanDigest: GateIdentity.fields.planDigest,
  source: ExportEnvelope,
  settings: ImportSettings,
})
export class PreparedVerification extends Context.Service<
  PreparedVerification,
  {
    readonly verify: (
      manifest: PagedManifest,
    ) => Effect.Effect<void, ImportInvalid>
  }
>()("chad/cloud/import/PreparedVerification") {}

export const preparedVerification = Layer.effect(
  PreparedVerification,
  Effect.gen(function* () {
    const db = drizzle(yield* D1Binding)
    const query = <A>(run: () => PromiseLike<A>) =>
      Effect.tryPromise({
        try: async () => await run(),
        catch: () => new ImportInvalid({ reason: "Target" }),
      })
    return PreparedVerification.of({
      verify: Effect.fnUntraced(function* (manifest) {
        const kinds = executionTables.filter(
          (table) => table !== "session_updates",
        )
        const observed = yield* query(() =>
          db
            .select({
              kind: sourceReceipts.kind,
              rows: count(),
            })
            .from(sourceReceipts)
            .where(
              and(
                eq(sourceReceipts.workspaceId, manifest.workspaceId),
                eq(sourceReceipts.importId, manifest.importId),
                eq(sourceReceipts.planDigest, manifest.normalizedPlanDigest),
                inArray(sourceReceipts.kind, kinds),
              ),
            )
            .groupBy(sourceReceipts.kind)
            .limit(7),
        )
        const counts = new Map(
          observed.map((entry) => [entry.kind, entry.rows]),
        )
        const updates = yield* query(() =>
          db
            .select({ rows: count() })
            .from(sourceUpdates)
            .where(
              and(
                eq(sourceUpdates.importId, manifest.importId),
                eq(sourceUpdates.planDigest, manifest.normalizedPlanDigest),
                eq(
                  sourceUpdates.consumedBy,
                  `import-history:${manifest.normalizedPlanDigest}`,
                ),
              ),
            ),
        )
        counts.set("session_updates", updates[0]?.rows ?? 0)
        for (const entry of manifest.coverage.operationalTables) {
          if (
            executionTables.includes(entry.table) &&
            (counts.get(entry.table) ?? 0) !== entry.rows
          )
            return yield* new ImportInvalid({ reason: "Conflict" })
        }
        const invalid = yield* query(() =>
          db
            .select({ rows: count() })
            .from(sourceReceipts)
            .leftJoin(
              T.sessions,
              eq(sourceReceipts.sessionId, T.sessions.sessionId),
            )
            .where(
              and(
                eq(sourceReceipts.workspaceId, manifest.workspaceId),
                eq(sourceReceipts.importId, manifest.importId),
                eq(sourceReceipts.planDigest, manifest.normalizedPlanDigest),
                eq(sourceReceipts.kind, "sessions"),
                sql`(${T.sessions.sessionId} IS NULL
            OR json_extract(${T.sessions.snapshot}, '$.importPublication') IS NOT 'Published'
            OR json_extract(${T.sessions.snapshot}, '$.nativeState.sourceSessionId') IS NOT ${sourceReceipts.sourceKey}
            OR json_extract(${T.sessions.snapshot}, '$.historyLength') IS NOT (
              SELECT COUNT(*) FROM execution_history
              WHERE session_id = ${T.sessions.sessionId}
              AND generation = json_extract(${T.sessions.snapshot}, '$.generation')
            ))`,
              ),
            ),
        )
        if (invalid[0]?.rows !== 0)
          return yield* new ImportInvalid({ reason: "Conflict" })
      }),
    })
  }),
)
const pagedExecutionTargets = Layer.effect(
  preparedProtocol.PagedTargets,
  Effect.gen(function* () {
    const execution = yield* ExecutionTargets
    const verification = yield* PreparedVerification
    const application = yield* ApplicationImportTargets
    const plugins = yield* PluginStore
    const gate = yield* ImportGate
    return preparedProtocol.PagedTargets.of({
      apply: Effect.fnUntraced(function* (identity, operations, context) {
        const first = operations[0]
        if (first !== undefined && "_tag" in first) {
          if (operations.length !== 1 || context.manifest === undefined)
            return yield* new ImportInvalid({ reason: "Limit" })
          yield* verification.verify(context.manifest)
          const plan = yield* loadApplicationPlan({
            workspaceId: identity.workspaceId,
            importId: identity.importId,
            planDigest: identity.planDigest,
          }).pipe(
            Effect.provideService(PluginStore, plugins),
            Effect.provideService(ImportGate, gate),
          )
          const total = context.manifest.application?.targetCount
          if (total === undefined || first.cursor >= total)
            return yield* new ImportInvalid({ reason: "Conflict" })
          yield* application.prepare(plan, first.cursor)
          const result = yield* application.apply(plan, first.cursor)
          const through = result.nextCursor ?? total
          if (through < Math.min(first.cursor + 32, total) || through > total)
            return yield* new ImportInvalid({ reason: "Blocked" })
          return
        }
        const core = yield* parse(
          Schema.Array(PreparedExecutionOperation),
          operations,
        )
        yield* execution.applyPrepared(identity, core, context)
      }),
    })
  }),
)
export const preparedTargets = pagedExecutionTargets.pipe(
  Layer.provideMerge(preparedVerification),
)

export const loadApplicationPlan = Effect.fnUntraced(function* (raw: unknown) {
  const owner = yield* parse(Address, raw)
  const { manifest, text } = yield* preparedProtocol.loadApplication(owner)
  if (new TextEncoder().encode(text).byteLength > ApplicationSliceBytes)
    return yield* new ImportInvalid({ reason: "Limit" })
  const artifact = yield* parse(Schema.fromJsonString(ApplicationSlice), text)
  const descriptor = manifest.application
  if (
    descriptor === undefined ||
    artifact.fullSourceDigest !== manifest.sourceDigest ||
    artifact.normalizedPlanDigest !== manifest.normalizedPlanDigest ||
    artifact.source.tables.some((table) => table.name === "session_messages") ||
    artifact.source.schema.some(
      (entry) =>
        entry.name === "session_messages" ||
        entry.tableName === "session_messages",
    ) ||
    (yield* sha256(
      JSON.stringify({
        mappingVersion: 2,
        sourceDigest: manifest.sourceDigest,
        settings: artifact.settings,
      }),
    )) !== manifest.normalizedPlanDigest
  )
    return yield* new ImportInvalid({ reason: "Conflict" })
  const slice = yield* planImport(
    JSON.stringify(artifact.source),
    artifact.settings,
  )
  if (
    !slice.sourceReady ||
    slice.blockers.length > 0 ||
    slice.sourceDigest !== descriptor.sourceDigest ||
    slice.planDigest !== descriptor.sourcePlanDigest ||
    slice.settings.workspaceId !== manifest.workspaceId ||
    slice.settings.importId !== manifest.importId ||
    slice.settings.sourceId !== manifest.sourceId ||
    nativeApplicationTargetCount(slice) !== descriptor.targetCount
  )
    return yield* new ImportInvalid({ reason: "Conflict" })
  const nonCore = (
    tables: ReadonlyArray<{ readonly table: string; readonly rows: number }>,
  ) => tables.filter((entry) => !executionTables.includes(entry.table))
  const metadata = manifest.coverage.operationalTables.filter(
    (entry) =>
      executionTables.includes(entry.table) &&
      entry.table !== "session_messages",
  )
  if (
    JSON.stringify(nonCore(slice.operationalTables)) !==
      JSON.stringify(nonCore(manifest.coverage.operationalTables)) ||
    JSON.stringify(
      slice.operationalTables.filter((entry) =>
        executionTables.includes(entry.table),
      ),
    ) !== JSON.stringify(metadata) ||
    JSON.stringify(slice.historicalTables) !==
      JSON.stringify(manifest.coverage.historicalTables)
  )
    return yield* new ImportInvalid({ reason: "Classification" })
  return {
    ...slice,
    sourceDigest: manifest.sourceDigest,
    planDigest: manifest.planDigest,
  }
})

export const prepareNativePagedImport = Effect.fnUntraced(function* (
  text: string,
  settings: unknown,
) {
  const plan = yield* planImport(text, settings)
  if ((plan.settings.archivedSessions?.length ?? 0) > 0)
    return yield* new ImportInvalid({ reason: "Classification" })
  if (
    plan.pendingIntents.some(
      (entry) => entry.disposition === "requires-reconciliation",
    )
  )
    return yield* new ImportInvalid({
      reason: "Blocked",
      unsupportedTables: ["cluster_messages"],
    })
  const core = yield* buildPreparedExecutionOperations(plan)
  const operations: Array<typeof PreparedOperation.Type> = [...core]
  const targetCount = nativeApplicationTargetCount(plan)
  let application:
    | {
        text: string
        sourceDigest: string
        sourcePlanDigest: string
        targetCount: number
      }
    | undefined
  if (targetCount > 0) {
    const source = {
      ...plan.envelope,
      schema: plan.envelope.schema.filter(
        (entry) =>
          entry.name !== "session_messages" &&
          entry.tableName !== "session_messages",
      ),
      tables: plan.envelope.tables.filter(
        (table) => table.name !== "session_messages",
      ),
    }
    const artifact = JSON.stringify({
      fullSourceDigest: plan.sourceDigest,
      normalizedPlanDigest: plan.planDigest,
      source,
      settings: plan.settings,
    })
    if (new TextEncoder().encode(artifact).byteLength > ApplicationSliceBytes)
      return yield* new ImportInvalid({ reason: "Limit" })
    const slice = yield* planImport(JSON.stringify(source), plan.settings)
    if (
      !slice.sourceReady ||
      nativeApplicationTargetCount(slice) !== targetCount
    )
      return yield* new ImportInvalid({ reason: "Blocked" })
    application = {
      text: artifact,
      sourceDigest: slice.sourceDigest,
      sourcePlanDigest: slice.planDigest,
      targetCount,
    }
    for (let cursor = 0; cursor < targetCount; cursor += 32)
      operations.push({ _tag: "ApplicationApply", cursor })
  }
  return yield* preparedProtocol.prepare(
    text,
    plan,
    operations,
    plan.operationalTables.map((entry) => entry.table),
    application,
  )
})

const Address = Schema.Struct({
  workspaceId: M.Identifier,
  importId: M.Identifier,
  planDigest: GateIdentity.fields.planDigest,
})
const parse = <S extends Schema.Codec<unknown, unknown>>(
  schema: S,
  raw: unknown,
) =>
  Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(raw).pipe(
    Effect.mapError(() => new ImportInvalid({ reason: "Conflict" })),
  )

export const completeNativePagedImport = Effect.fnUntraced(function* (
  raw: unknown,
) {
  const address = yield* parse(Address, raw)
  const gate = yield* ImportGate
  const existing = yield* loadReceipt({
    workspaceId: address.workspaceId,
    importId: address.importId,
  })
  if (existing !== null) {
    if (existing.planDigest !== address.planDigest)
      return yield* new ImportInvalid({ reason: "Conflict" })
    const identity = {
      ...address,
      sourceDigest: existing.sourceDigest,
    }
    yield* (yield* ImportAuthorization).authorize({
      purpose: "activate",
      ...identity,
    })
    yield* gate.complete(identity, existing.receiptId)
    return existing
  }
  const { manifest } = yield* preparedProtocol.applied(address)
  const coverage = manifest.coverage
  if (
    coverage.operationalTables.some(
      (entry) => entry.rows > 0 && !coverage.mappedTables.includes(entry.table),
    )
  )
    return yield* new ImportInvalid({ reason: "Blocked" })
  yield* (yield* PreparedVerification).verify(manifest)
  if (manifest.application !== undefined) {
    const plan = yield* loadApplicationPlan(address)
    const verification = yield* (yield* ApplicationImportTargets).verify(plan)
    if (
      verification.sourceDigest !== manifest.sourceDigest ||
      verification.planDigest !== manifest.planDigest ||
      JSON.stringify(verification.operationalTables) !==
        JSON.stringify(
          coverage.operationalTables.filter(
            (entry) => !executionTables.includes(entry.table),
          ),
        )
    )
      return yield* new ImportInvalid({ reason: "Conflict" })
  } else if (
    coverage.operationalTables.some(
      (entry) => entry.rows > 0 && !executionTables.includes(entry.table),
    )
  ) {
    return yield* new ImportInvalid({ reason: "Blocked" })
  }
  yield* gate.beginActivation({
    workspaceId: manifest.workspaceId,
    importId: manifest.importId,
    sourceDigest: manifest.sourceDigest,
    planDigest: manifest.planDigest,
  })
  const inventory = (tables: typeof coverage.operationalTables) =>
    Effect.forEach(
      tables,
      Effect.fnUntraced(function* (table) {
        return {
          sourceStore: `sqlite-table/${yield* sha256(table.table)}`,
          rows: table.rows,
        }
      }),
    )
  const operational = yield* inventory(coverage.operationalTables)
  const historical = yield* inventory(coverage.historicalTables)
  const operationalSourceRows = operational.reduce(
    (total, entry) => total + entry.rows,
    0,
  )
  const evidence = {
    version: 1,
    state: "Activated",
    workspaceId: manifest.workspaceId,
    importId: manifest.importId,
    sourceId: manifest.sourceId,
    sourceDigest: manifest.sourceDigest,
    planDigest: manifest.planDigest,
    operationalSourceRows,
    verifiedOperationalSourceRows: operationalSourceRows,
    historicalSourceRows: historical.reduce(
      (total, entry) => total + entry.rows,
      0,
    ),
    tableCount: operational.length + historical.length,
    operational,
    historical,
    operationalMigrationComplete: true,
    archiveVerified: true,
    liveHandoverAuthorized: false,
  }
  const receipt = yield* parse(ImportReceipt, {
    receiptId: yield* sha256(JSON.stringify(evidence)),
    ...evidence,
  })
  const store = yield* PluginStore
  const key = `${yield* sha256(manifest.importId)}/receipt`
  const content = yield* parse(Schema.Json, receipt)
  yield* store
    .compareAndSet({
      scope: M.Scope.make({
        _tag: "Workspace",
        workspaceId: manifest.workspaceId,
      }),
      plugin: "chad.import.staging",
      key,
      expectedRevision: 0,
      value: { _tag: "Json", content },
      provenance: {
        sourceStore: "import-activation",
        sourceKey: key,
        sourceVersion: manifest.planDigest,
        importId: manifest.importId,
      },
    })
    .pipe(
      Effect.catch(() =>
        Effect.gen(function* () {
          const observed = yield* loadReceipt({
            workspaceId: manifest.workspaceId,
            importId: manifest.importId,
          })
          if (observed?.receiptId !== receipt.receiptId)
            return yield* new ImportInvalid({ reason: "Conflict" })
        }),
      ),
    )
  yield* gate.complete(
    {
      workspaceId: manifest.workspaceId,
      importId: manifest.importId,
      sourceDigest: manifest.sourceDigest,
      planDigest: manifest.planDigest,
    },
    receipt.receiptId,
  )
  return receipt
})
