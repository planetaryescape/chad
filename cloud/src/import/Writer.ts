import { Context, Effect, Schema } from "effect"
import {
  ImportArchive,
  ImportSource,
  Retain,
} from "../persistence/ImportArchive.ts"
import type {
  ArchivePage,
  Export as ArchiveExport,
} from "../persistence/ImportArchive.ts"
import * as Persistence from "../persistence/Model.ts"
import { PluginStore } from "../persistence/PluginStore.ts"
import { ImportInvalid } from "./Envelope.ts"
import { planImport, sha256 } from "./Plan.ts"
import type { ImportPlan } from "./Plan.ts"
import { loadReceipt, saveReceipt } from "./Receipt.ts"
import type { TargetVerification } from "./Receipt.ts"
import { ImportGate } from "./Gate.ts"

export interface ImportGrant {
  readonly purpose: "stage" | "activate" | "release"
  readonly workspaceId: string
  readonly importId: string
  readonly sourceDigest: string
  readonly planDigest: string
}

export class ImportAuthorization extends Context.Service<
  ImportAuthorization,
  {
    readonly authorize: (
      request: ImportGrant,
    ) => Effect.Effect<void, ImportInvalid>
  }
>()("chad/cloud/import/ImportAuthorization") {}

export class ImportTargets extends Context.Service<
  ImportTargets,
  {
    readonly prepare: (plan: ImportPlan) => Effect.Effect<void, ImportInvalid>
    readonly apply: (plan: ImportPlan) => Effect.Effect<
      {
        readonly nextCursor: number | null
        readonly verification?: TargetVerification
      },
      ImportInvalid
    >
  }
>()("chad/cloud/import/ImportTargets") {}

export class ApplicationImportTargets extends Context.Service<
  ApplicationImportTargets,
  {
    readonly prepare: (
      plan: ImportPlan,
      cursor: number,
    ) => Effect.Effect<void, ImportInvalid>
    readonly apply: (
      plan: ImportPlan,
      cursor: number,
    ) => Effect.Effect<{ readonly nextCursor: number | null }, ImportInvalid>
    readonly verify: (
      plan: ImportPlan,
    ) => Effect.Effect<TargetVerification, ImportInvalid>
  }
>()("chad/cloud/import/ApplicationImportTargets") {}

export const ImportWriteInput = Schema.Struct({
  text: Schema.String,
  settings: Schema.Unknown,
  expectedPlanDigest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  cursor: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  ),
  batchSize: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32 })),
  ),
})

const safe = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.mapError((error) => {
      if (
        error instanceof Persistence.PersistenceError &&
        (error.reason === "conflict" || error.reason === "not_found")
      ) {
        return new ImportInvalid({ reason: "Conflict" })
      }
      return new ImportInvalid({ reason: "Target" })
    }),
  )

const StageManifest = Schema.Struct({
  state: Schema.Literal("Staged"),
  sourceDigest: Schema.String,
  planDigest: Schema.String,
  sourceChunks: Schema.Int,
  tableChunks: Schema.Int,
  operationalChunks: Schema.Int,
  blockers: Schema.Int,
})
const StageProgress = Schema.Struct({
  sourceDigest: Schema.String,
  planDigest: Schema.String,
  completed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  totalRecords: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})

const operationalData = (plan: ImportPlan) => ({
  version: 1,
  sourceDigest: plan.sourceDigest,
  planDigest: plan.planDigest,
  settings: plan.settings,
  source: plan.source,
  sessions: plan.sessions,
  timers: plan.timers,
  timerTargets: plan.timerTargets,
  cronJobs: plan.cronJobs,
  workspace: plan.workspace,
  scoped: plan.scoped,
  connections: plan.connections,
  reconciliations: plan.reconciliations,
  pendingIntents: plan.pendingIntents,
  pendingRequests: plan.pendingRequests,
  executionRequests: plan.executionRequests,
  queuedRuns: plan.queuedRuns,
  operationalTables: plan.operationalTables,
  applicationTables: plan.applicationTables,
  executionTables: plan.executionTables,
  historicalTables: plan.historicalTables,
  blockers: plan.blockers,
})

function chunks(text: string) {
  const bytes = new TextEncoder().encode(text)
  const result: Array<string> = []
  for (let offset = 0; offset < bytes.length; offset += 24576) {
    let binary = ""
    for (const byte of bytes.subarray(offset, offset + 24576))
      binary += String.fromCharCode(byte)
    result.push(btoa(binary))
  }
  return result
}

const parsedInput = Effect.fnUntraced(function* (
  raw: unknown,
  purpose: ImportGrant["purpose"],
) {
  const input = yield* Schema.decodeUnknownEffect(ImportWriteInput, {
    onExcessProperty: "error",
  })(raw).pipe(Effect.mapError(() => new ImportInvalid({ reason: "Envelope" })))
  if (new TextEncoder().encode(input.text).byteLength > 4 * 1024 * 1024) {
    return yield* new ImportInvalid({ reason: "Limit" })
  }
  const plan = yield* planImport(input.text, input.settings)
  if (plan.planDigest !== input.expectedPlanDigest)
    return yield* new ImportInvalid({ reason: "Conflict" })
  const authorization = yield* ImportAuthorization
  yield* authorization.authorize({
    purpose,
    workspaceId: plan.settings.workspaceId,
    importId: plan.settings.importId,
    sourceDigest: plan.sourceDigest,
    planDigest: plan.planDigest,
  })
  return { input, plan, importKey: yield* sha256(plan.settings.importId) }
})

export const stageImport = Effect.fnUntraced(function* (raw: unknown) {
  const { input, plan, importKey } = yield* parsedInput(raw, "stage")
  const archive = yield* ImportArchive
  const plugins = yield* PluginStore
  const sourceChunks = chunks(input.text)
  const tableCopies = []
  for (const table of plan.envelope.tables) {
    const sourceStore = `sqlite-table/${yield* sha256(table.name)}`
    const disposition = plan.operationalTables.some(
      (entry) => entry.table === table.name,
    )
      ? "source_metadata"
      : "retained_history"
    for (const [index, base64] of chunks(JSON.stringify(table)).entries()) {
      tableCopies.push({ sourceStore, index, base64, disposition })
    }
  }
  const operationalChunks = chunks(JSON.stringify(operationalData(plan)))
  const identity = {
    workspaceId: plan.settings.workspaceId,
    importId: plan.settings.importId,
  }
  const manifest = {
    state: "Staged",
    sourceDigest: plan.sourceDigest,
    planDigest: plan.planDigest,
    sourceChunks: sourceChunks.length,
    tableChunks: tableCopies.length,
    operationalChunks: operationalChunks.length,
    blockers: plan.blockers.length,
  }
  const metadata = yield* Persistence.decode(Schema.Json, {
    format: "chad-staged-import",
    version: 1,
    sourceDigest: plan.sourceDigest,
    planDigest: plan.planDigest,
    bytes: new TextEncoder().encode(input.text).byteLength,
    sourceChunks: sourceChunks.length,
    tableChunks: tableCopies.length,
    operationalChunks: operationalChunks.length,
  }).pipe(Effect.mapError(() => new ImportInvalid({ reason: "Envelope" })))
  const source = {
    archiveVersion: 1,
    sourceId: plan.settings.sourceId,
    sourceVersion: plan.sourceDigest,
    exportedAt: Date.parse(plan.envelope.provenance.exportedAt),
    metadata: { _tag: "Json", content: metadata },
  }
  const parsedSource = yield* Persistence.decode(ImportSource, source).pipe(
    Effect.mapError(() => new ImportInvalid({ reason: "Envelope" })),
  )
  yield* safe(Persistence.encode(parsedSource))
  const retained = sourceChunks.map((base64, index) => ({
    ...identity,
    sourceStore: "sqlite-envelope",
    record: {
      sourceKey: `chunk/${String(index).padStart(8, "0")}`,
      sourceVersion: plan.sourceDigest,
      disposition: "source_metadata",
      payload: { _tag: "Bytes", base64 },
      provenance: {
        sourceStore: "sqlite-envelope",
        sourceKey: `chunk/${String(index).padStart(8, "0")}`,
        sourceVersion: plan.sourceDigest,
        importId: plan.settings.importId,
      },
    },
  }))
  for (const copy of tableCopies) {
    const sourceKey = `chunk/${String(copy.index).padStart(8, "0")}`
    retained.push({
      ...identity,
      sourceStore: copy.sourceStore,
      record: {
        sourceKey,
        sourceVersion: plan.sourceDigest,
        disposition: copy.disposition,
        payload: { _tag: "Bytes", base64: copy.base64 },
        provenance: {
          sourceStore: copy.sourceStore,
          sourceKey,
          sourceVersion: plan.sourceDigest,
          importId: plan.settings.importId,
        },
      },
    })
  }
  const archiveRecords = yield* Effect.forEach(retained, (record) =>
    safe(Persistence.decode(Retain, record)),
  )
  for (const record of archiveRecords)
    yield* safe(Persistence.encode(record.record))
  const scope = { _tag: "Workspace", workspaceId: plan.settings.workspaceId }
  const scopeValue = yield* safe(Persistence.decode(Persistence.Scope, scope))
  const stageValues = operationalChunks.map((base64, index) => ({
    key: `${importKey}/data/${String(index).padStart(8, "0")}`,
    value: { _tag: "Bytes", base64 },
  }))
  const manifestJson = yield* safe(Persistence.decode(Schema.Json, manifest))
  const values = [
    ...stageValues,
    {
      key: `${importKey}/manifest`,
      value: { _tag: "Json", content: manifestJson },
    },
  ]
  const mutations = yield* Effect.forEach(values, (entry) =>
    Effect.gen(function* () {
      const value = yield* safe(
        Persistence.decode(Persistence.Payload, entry.value),
      )
      yield* safe(Persistence.encode(value))
      return {
        scope: scopeValue,
        plugin: "chad.import.staging",
        key: entry.key,
        expectedRevision: 0,
        value,
        provenance: {
          sourceStore: "operational-staging",
          sourceKey: entry.key,
          sourceVersion: plan.planDigest,
          importId: plan.settings.importId,
        },
      }
    }),
  )
  const totalRecords = archiveRecords.length + mutations.length
  const progressAddress = {
    scope: scopeValue,
    plugin: "chad.import.staging",
    key: `${importKey}/progress`,
  }
  const previousProgress = yield* safe(plugins.get(progressAddress))
  let completed = 0
  if (previousProgress) {
    if (previousProgress.value?._tag !== "Json")
      return yield* new ImportInvalid({ reason: "Conflict" })
    const progress = yield* safe(
      Persistence.decode(StageProgress, previousProgress.value.content),
    )
    if (
      progress.sourceDigest !== plan.sourceDigest ||
      progress.planDigest !== plan.planDigest ||
      progress.totalRecords !== totalRecords ||
      progress.completed > totalRecords
    )
      return yield* new ImportInvalid({ reason: "Conflict" })
    completed = progress.completed
  }
  if (input.cursor !== undefined && input.cursor > completed) {
    return yield* new ImportInvalid({ reason: "Conflict" })
  }
  if (
    input.cursor !== undefined &&
    input.cursor < completed &&
    completed < totalRecords
  ) {
    return {
      ...manifest,
      state: "Staging",
      nextCursor: completed,
      completedRecords: completed,
      totalRecords,
      operationalMigrationComplete: false,
    }
  }
  const gate = yield* ImportGate
  yield* gate.acquire({
    ...identity,
    sourceDigest: plan.sourceDigest,
    planDigest: plan.planDigest,
  })
  yield* safe(archive.register({ ...identity, source: parsedSource }))
  const through = Math.min(completed + (input.batchSize ?? 32), totalRecords)
  for (let index = completed; index < through; index++) {
    if (index < archiveRecords.length) {
      const record = archiveRecords[index]
      if (!record) return yield* new ImportInvalid({ reason: "Conflict" })
      yield* safe(archive.retain(record))
      continue
    }
    const mutation = mutations[index - archiveRecords.length]
    if (!mutation) return yield* new ImportInvalid({ reason: "Conflict" })
    const address = {
      scope: mutation.scope,
      plugin: mutation.plugin,
      key: mutation.key,
    }
    const existing = yield* safe(plugins.get(address))
    if (existing) {
      if (
        JSON.stringify(existing.value) !== JSON.stringify(mutation.value) ||
        JSON.stringify(existing.provenance) !==
          JSON.stringify(mutation.provenance)
      )
        return yield* new ImportInvalid({ reason: "Conflict" })
    } else {
      yield* plugins.compareAndSet(mutation).pipe(
        Effect.catch(() =>
          Effect.gen(function* () {
            const observed = yield* safe(plugins.get(address))
            if (
              !observed ||
              JSON.stringify(observed.value) !==
                JSON.stringify(mutation.value) ||
              JSON.stringify(observed.provenance) !==
                JSON.stringify(mutation.provenance)
            )
              return yield* new ImportInvalid({ reason: "Conflict" })
            return observed
          }),
        ),
      )
    }
  }
  if (through > completed) {
    const progress = yield* safe(
      Persistence.decode(Schema.Json, {
        sourceDigest: plan.sourceDigest,
        planDigest: plan.planDigest,
        completed: through,
        totalRecords,
      }),
    )
    yield* plugins
      .compareAndSet({
        ...progressAddress,
        expectedRevision: previousProgress?.revision ?? 0,
        value: { _tag: "Json", content: progress },
        provenance: {
          sourceStore: "operational-staging",
          sourceKey: progressAddress.key,
          sourceVersion: plan.planDigest,
          importId: plan.settings.importId,
        },
      })
      .pipe(
        Effect.catch(() =>
          Effect.gen(function* () {
            const observed = yield* safe(plugins.get(progressAddress))
            if (observed?.value?._tag !== "Json")
              return yield* new ImportInvalid({ reason: "Conflict" })
            const current = yield* safe(
              Persistence.decode(StageProgress, observed.value.content),
            )
            if (
              current.sourceDigest !== plan.sourceDigest ||
              current.planDigest !== plan.planDigest ||
              current.totalRecords !== totalRecords ||
              current.completed < through
            )
              return yield* new ImportInvalid({ reason: "Conflict" })
            return observed
          }),
        ),
      )
  }
  if (through === totalRecords) yield* safe(archive.seal(identity))
  return {
    ...manifest,
    state: through === totalRecords ? "Staged" : "Staging",
    nextCursor: through === totalRecords ? null : through,
    completedRecords: through,
    totalRecords,
    operationalMigrationComplete: false,
  }
})

export const activateImport = Effect.fnUntraced(function* (raw: unknown) {
  const { input, plan, importKey } = yield* parsedInput(raw, "activate")
  if (!plan.sourceReady) return yield* new ImportInvalid({ reason: "Blocked" })
  const targets = yield* ImportTargets
  const gate = yield* ImportGate
  const gateIdentity = {
    workspaceId: plan.settings.workspaceId,
    importId: plan.settings.importId,
    sourceDigest: plan.sourceDigest,
    planDigest: plan.planDigest,
  }
  yield* gate.acquire(gateIdentity)
  const archive = yield* ImportArchive
  const plugins = yield* PluginStore
  const storedSource = yield* safe(
    archive.source({
      workspaceId: plan.settings.workspaceId,
      importId: plan.settings.importId,
    }),
  )
  if (storedSource.sourceVersion !== plan.sourceDigest)
    return yield* new ImportInvalid({ reason: "Conflict" })
  const expectedChunks = chunks(input.text)
  let cursor: string | null = null
  let count = 0
  do {
    const address = {
      workspaceId: plan.settings.workspaceId,
      importId: plan.settings.importId,
      sourceStore: "sqlite-envelope",
      limit: 50,
    }
    const query: typeof ArchiveExport.Type =
      cursor === null ? address : { ...address, after: cursor }
    const page: ArchivePage = yield* safe(archive.exportPage(query))
    for (const record of page.items) {
      if (
        record.sourceKey !== `chunk/${String(count).padStart(8, "0")}` ||
        record.sourceVersion !== plan.sourceDigest ||
        record.payload._tag !== "Bytes" ||
        record.payload.base64 !== expectedChunks[count]
      )
        return yield* new ImportInvalid({ reason: "Conflict" })
      count++
    }
    if (
      page.next !== null &&
      (page.items.length === 0 || count >= expectedChunks.length)
    ) {
      return yield* new ImportInvalid({ reason: "Conflict" })
    }
    cursor = page.next
  } while (cursor !== null)
  if (count !== expectedChunks.length)
    return yield* new ImportInvalid({ reason: "Conflict" })
  const manifest = yield* safe(
    plugins.get({
      scope: { _tag: "Workspace", workspaceId: plan.settings.workspaceId },
      plugin: "chad.import.staging",
      key: `${importKey}/manifest`,
    }),
  )
  if (manifest?.value?._tag !== "Json")
    return yield* new ImportInvalid({ reason: "Conflict" })
  const state = yield* safe(
    Persistence.decode(StageManifest, manifest.value.content),
  )
  if (
    state.planDigest !== plan.planDigest ||
    state.sourceDigest !== plan.sourceDigest ||
    state.sourceChunks !== expectedChunks.length ||
    state.blockers !== plan.blockers.length
  ) {
    return yield* new ImportInvalid({ reason: "Conflict" })
  }
  const expectedOperational = chunks(JSON.stringify(operationalData(plan)))
  const expectedTableChunks = plan.envelope.tables.reduce(
    (total, table) => total + chunks(JSON.stringify(table)).length,
    0,
  )
  if (state.tableChunks !== expectedTableChunks) {
    return yield* new ImportInvalid({ reason: "Conflict" })
  }
  if (state.operationalChunks !== expectedOperational.length) {
    return yield* new ImportInvalid({ reason: "Conflict" })
  }
  for (const [index, base64] of expectedOperational.entries()) {
    const chunk = yield* safe(
      plugins.get({
        scope: { _tag: "Workspace", workspaceId: plan.settings.workspaceId },
        plugin: "chad.import.staging",
        key: `${importKey}/data/${String(index).padStart(8, "0")}`,
      }),
    )
    if (chunk?.value?._tag !== "Bytes" || chunk.value.base64 !== base64) {
      return yield* new ImportInvalid({ reason: "Conflict" })
    }
  }
  const gateState = yield* gate.status
  if (gateState?.phase === "CompletePaused" || gateState?.phase === "Open") {
    const existing = yield* loadReceipt({
      workspaceId: plan.settings.workspaceId,
      importId: plan.settings.importId,
    })
    if (
      !existing ||
      existing.receiptId !== gateState.receiptId ||
      existing.sourceDigest !== plan.sourceDigest ||
      existing.planDigest !== plan.planDigest
    )
      return yield* new ImportInvalid({ reason: "Conflict" })
    return {
      state: "Activated",
      nextCursor: null,
      sourceDigest: plan.sourceDigest,
      planDigest: plan.planDigest,
      historicalTablesRetained: plan.historicalTables.length,
      liveHandoverAuthorized: false,
      operationalMigrationComplete: existing.operationalMigrationComplete,
      receipt: existing,
    }
  }
  yield* targets.prepare(plan)
  yield* gate.beginActivation(gateIdentity)
  const applied = yield* targets.apply(plan)
  const receipt =
    applied.nextCursor === null
      ? yield* saveReceipt(plan, applied.verification)
      : null
  if (receipt) yield* gate.complete(gateIdentity, receipt.receiptId)
  return {
    state: applied.nextCursor === null ? "Activated" : "Activating",
    nextCursor: applied.nextCursor,
    sourceDigest: plan.sourceDigest,
    planDigest: plan.planDigest,
    historicalTablesRetained: plan.historicalTables.length,
    liveHandoverAuthorized: false,
    operationalMigrationComplete:
      receipt?.operationalMigrationComplete ?? false,
    receipt,
  }
})
