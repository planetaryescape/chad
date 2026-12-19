import { Context, Effect, Schema } from "effect"
import { canonicalJson } from "../../../src/shared/HistoryCodec.ts"
import { ImportArchive } from "../persistence/ImportArchive.ts"
import * as M from "../persistence/Model.ts"
import { PluginStore } from "../persistence/PluginStore.ts"
import { ImportInvalid } from "./Envelope.ts"
import { sha256 } from "./Digest.ts"
import { GateIdentity, ImportGate } from "./Gate.ts"
import type { ImportPlan } from "./Plan.ts"
import { ImportAuthorization } from "./Writer.ts"

export const SourceChunkBytes = 24 * 1024
export const OperationPageBytes = 512 * 1024
export const ManifestBytes = 512 * 1024
export const ApplicationSliceBytes = 5 * 1024 * 1024
export const ApplicationChunkBytes = 16 * 1024
const MaxSourceBytes = 64 * 1024 * 1024
const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))
const Index = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65535 }))
const SourceDescriptor = Schema.Struct({
  digest: Digest,
  bytes: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: SourceChunkBytes }),
  ),
})
const PageDescriptor = Schema.Struct({
  digest: Digest,
  bytes: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: OperationPageBytes }),
  ),
  first: Index,
  count: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32 })),
  weight: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32 })),
})
export const ApplicationDescriptor = Schema.Struct({
  sourceDigest: Digest,
  sourcePlanDigest: Digest,
  digest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{128}$/)),
  bytes: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: ApplicationSliceBytes }),
  ),
  targetCount: Index,
  chunks: Schema.Array(SourceDescriptor).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(320),
  ),
})
const TableCount = Schema.Struct({
  table: M.Identifier,
  rows: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
export const PreparedCoverage = Schema.Struct({
  operationalTables: Schema.Array(TableCount).check(Schema.isMaxLength(256)),
  historicalTables: Schema.Array(TableCount).check(Schema.isMaxLength(256)),
  mappedTables: Schema.Array(M.Identifier).check(Schema.isMaxLength(256)),
})
export const PagedManifestBody = Schema.Struct({
  format: Schema.Literal("chad-prepared-import"),
  version: Schema.Literal(1),
  workspaceId: M.Identifier,
  importId: M.Identifier,
  sourceId: M.Identifier,
  sourceDigest: Digest,
  normalizedPlanDigest: Digest,
  exportedAt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  sourceBytes: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: MaxSourceBytes }),
  ),
  source: Schema.Array(SourceDescriptor).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(2731),
  ),
  pages: Schema.Array(PageDescriptor).check(Schema.isMaxLength(65536)),
  totalOperations: Index,
  coverage: PreparedCoverage,
  application: Schema.optionalKey(ApplicationDescriptor),
})
export const PagedManifest = Schema.Struct({
  ...PagedManifestBody.fields,
  planDigest: Digest,
})
export type PagedManifest = typeof PagedManifest.Type
const Address = Schema.Struct({
  workspaceId: M.Identifier,
  importId: M.Identifier,
  planDigest: Digest,
})
const Indexed = Schema.Struct({ ...Address.fields, index: Index })
const SourceInput = Schema.Struct({
  ...Indexed.fields,
  base64: Schema.String.check(
    Schema.isMaxLength(4 * Math.ceil(SourceChunkBytes / 3)),
  ),
})
const PageInput = Schema.Struct({
  ...Indexed.fields,
  text: Schema.String.check(Schema.isMaxLength(OperationPageBytes)),
})
const Marker = Schema.Struct({ digest: Digest })
const safe = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError(() => new ImportInvalid({ reason: "Conflict" })))
const decode = <S extends Schema.Codec<unknown, unknown>>(
  schema: S,
  raw: unknown,
) =>
  Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(raw).pipe(
    Effect.mapError(() => new ImportInvalid({ reason: "Envelope" })),
  )
const byteLength = (text: string) => new TextEncoder().encode(text).byteLength
const hashBytes = (
  bytes: Uint8Array,
  algorithm: "SHA-256" | "SHA-512" = "SHA-256",
) =>
  Effect.tryPromise({
    try: async () => {
      const digest = await crypto.subtle.digest(
        algorithm,
        new Uint8Array(bytes),
      )
      return Array.from(new Uint8Array(digest), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("")
    },
    catch: () => new ImportInvalid({ reason: "Envelope" }),
  })
const sourceKey = (index: number) => `chunk/${String(index).padStart(8, "0")}`
const identity = (manifest: PagedManifest): GateIdentity => ({
  workspaceId: manifest.workspaceId,
  importId: manifest.importId,
  sourceDigest: manifest.sourceDigest,
  planDigest: manifest.planDigest,
})
const manifestBody = (manifest: PagedManifest) => ({
  format: manifest.format,
  version: manifest.version,
  workspaceId: manifest.workspaceId,
  importId: manifest.importId,
  sourceId: manifest.sourceId,
  sourceDigest: manifest.sourceDigest,
  normalizedPlanDigest: manifest.normalizedPlanDigest,
  exportedAt: manifest.exportedAt,
  sourceBytes: manifest.sourceBytes,
  source: manifest.source,
  pages: manifest.pages,
  totalOperations: manifest.totalOperations,
  coverage: manifest.coverage,
  ...(manifest.application === undefined
    ? {}
    : { application: manifest.application }),
})

export interface PreparedPageContext {
  readonly normalizedPlanDigest: string
  readonly pageIndex: number
  readonly totalPages: number
  readonly firstOperation: number
  readonly totalOperations: number
  readonly manifest?: PagedManifest
}

export const makePagedProtocol = <S extends Schema.Codec<unknown, unknown>>(
  Operation: S,
  weight: (operation: S["Type"]) => number = () => 1,
) => {
  const Page = Schema.Struct({
    version: Schema.Literal(1),
    operations: Schema.Array(Operation).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(32),
    ),
  })
  class PagedTargets extends Context.Service<
    PagedTargets,
    {
      readonly apply: (
        owner: GateIdentity,
        operations: ReadonlyArray<S["Type"]>,
        context: PreparedPageContext,
      ) => Effect.Effect<void, ImportInvalid, ImportAuthorization>
    }
  >()("chad/cloud/import/PagedTargets") {}

  const parseManifest = Effect.fnUntraced(function* (raw: unknown) {
    const manifest = yield* decode(PagedManifest, raw)
    const text = canonicalJson(manifestBody(manifest))
    if (byteLength(text) > ManifestBytes)
      return yield* new ImportInvalid({ reason: "Limit" })
    if ((yield* sha256(text)) !== manifest.planDigest)
      return yield* new ImportInvalid({ reason: "Conflict" })
    if (
      manifest.source.length !==
      Math.ceil(manifest.sourceBytes / SourceChunkBytes)
    ) {
      return yield* new ImportInvalid({ reason: "Conflict" })
    }
    for (const [index, chunk] of manifest.source.entries()) {
      if (
        chunk.bytes !==
        Math.min(
          SourceChunkBytes,
          manifest.sourceBytes - index * SourceChunkBytes,
        )
      ) {
        return yield* new ImportInvalid({ reason: "Conflict" })
      }
    }
    let first = 0
    for (const page of manifest.pages) {
      if (page.first !== first)
        return yield* new ImportInvalid({ reason: "Conflict" })
      first += page.count
    }
    if (first !== manifest.totalOperations)
      return yield* new ImportInvalid({ reason: "Conflict" })
    if (manifest.application !== undefined) {
      const app = manifest.application
      if (
        app.chunks.length !== Math.ceil(app.bytes / ApplicationChunkBytes) ||
        app.chunks.some(
          (chunk, index) =>
            chunk.bytes !==
            Math.min(
              ApplicationChunkBytes,
              app.bytes - index * ApplicationChunkBytes,
            ),
        )
      )
        return yield* new ImportInvalid({ reason: "Conflict" })
    }
    const classified = [
      ...manifest.coverage.operationalTables,
      ...manifest.coverage.historicalTables,
    ]
    if (
      new Set(classified.map((entry) => entry.table)).size !==
        classified.length ||
      new Set(manifest.coverage.mappedTables).size !==
        manifest.coverage.mappedTables.length ||
      manifest.coverage.mappedTables.some(
        (table) =>
          !manifest.coverage.operationalTables.some(
            (entry) => entry.table === table,
          ),
      )
    )
      return yield* new ImportInvalid({ reason: "Classification" })
    return manifest
  })
  const address = Effect.fnUntraced(function* (
    owner: typeof Address.Type,
    suffix: string,
  ) {
    return {
      scope: M.Scope.make({
        _tag: "Workspace",
        workspaceId: owner.workspaceId,
      }),
      plugin: "chad.import.paged",
      key: `${yield* sha256(owner.importId)}/${owner.planDigest}/${suffix}`,
    }
  })
  const read = Effect.fnUntraced(function* (
    owner: typeof Address.Type,
    suffix: string,
  ) {
    return yield* safe((yield* PluginStore).get(yield* address(owner, suffix)))
  })
  const immutable = Effect.fnUntraced(function* (
    owner: typeof Address.Type,
    suffix: string,
    raw: unknown,
  ) {
    const plugins = yield* PluginStore
    const target = yield* address(owner, suffix)
    const content = yield* decode(Schema.Json, raw)
    const provenance = {
      sourceStore: "prepared-import",
      sourceKey: target.key,
      sourceVersion: owner.planDigest,
      importId: owner.importId,
    }
    const same = Effect.fnUntraced(function* () {
      const stored = yield* safe(plugins.get(target))
      if (
        stored?.value?._tag !== "Json" ||
        canonicalJson(stored.value.content) !== canonicalJson(content) ||
        canonicalJson(stored.provenance) !== canonicalJson(provenance)
      ) {
        return yield* new ImportInvalid({ reason: "Conflict" })
      }
    })
    const current = yield* safe(plugins.get(target))
    if (current !== null) return yield* same()
    yield* plugins
      .compareAndSet({
        ...target,
        expectedRevision: 0,
        value: { _tag: "Json", content },
        provenance,
      })
      .pipe(Effect.catch(() => same()))
  })
  const load = Effect.fnUntraced(function* (
    raw: unknown,
    purpose: "stage" | "activate",
  ) {
    const owner = yield* decode(Address, raw)
    const stored = yield* read(owner, "manifest")
    if (stored?.value?._tag !== "Json")
      return yield* new ImportInvalid({ reason: "Conflict" })
    const manifest = yield* parseManifest(stored.value.content)
    if (
      manifest.workspaceId !== owner.workspaceId ||
      manifest.importId !== owner.importId ||
      manifest.planDigest !== owner.planDigest
    )
      return yield* new ImportInvalid({ reason: "Conflict" })
    yield* (yield* ImportAuthorization).authorize({
      purpose,
      ...identity(manifest),
    })
    const gate = yield* ImportGate
    const state = yield* gate.status
    if (
      state === null ||
      state.phase === "Open" ||
      state.phase === "CompletePaused" ||
      state.workspaceId !== manifest.workspaceId ||
      state.importId !== manifest.importId ||
      state.sourceDigest !== manifest.sourceDigest ||
      state.planDigest !== manifest.planDigest
    ) {
      return yield* new ImportInvalid({ reason: "Conflict" })
    }
    return manifest
  })
  const requireMarker = Effect.fnUntraced(function* (
    owner: typeof Address.Type,
    suffix: string,
    digest: string,
  ) {
    const stored = yield* read(owner, suffix)
    if (stored?.value?._tag !== "Json")
      return yield* new ImportInvalid({ reason: "Blocked" })
    const marker = yield* decode(Marker, stored.value.content)
    if (marker.digest !== digest)
      return yield* new ImportInvalid({ reason: "Conflict" })
  })
  const parsePage = Effect.fnUntraced(function* (
    manifest: PagedManifest,
    index: number,
    text: string,
  ) {
    const descriptor = manifest.pages[index]
    if (
      descriptor === undefined ||
      byteLength(text) !== descriptor.bytes ||
      (yield* sha256(text)) !== descriptor.digest
    )
      return yield* new ImportInvalid({ reason: "Conflict" })
    const page = yield* decode(Schema.fromJsonString(Page), text)
    if (page.operations.length !== descriptor.count)
      return yield* new ImportInvalid({ reason: "Conflict" })
    const logicalWeight = page.operations.reduce(
      (total, operation) => total + weight(operation),
      0,
    )
    if (
      !Number.isSafeInteger(logicalWeight) ||
      logicalWeight < 1 ||
      logicalWeight > 32 ||
      page.operations.some(
        (operation) =>
          !Number.isSafeInteger(weight(operation)) || weight(operation) < 1,
      ) ||
      logicalWeight !== descriptor.weight
    )
      return yield* new ImportInvalid({ reason: "Limit" })
    return page
  })

  const prepare = Effect.fnUntraced(function* (
    text: string,
    plan: ImportPlan,
    operations: ReadonlyArray<S["Type"]>,
    mappedTables: ReadonlyArray<string> = [],
    application?: {
      readonly text: string
      readonly sourceDigest: string
      readonly sourcePlanDigest: string
      readonly targetCount: number
    },
  ) {
    if (!plan.sourceReady || plan.blockers.length > 0)
      return yield* new ImportInvalid({ reason: "Blocked" })
    const bytes = new TextEncoder().encode(text)
    if (bytes.length < 1 || bytes.length > MaxSourceBytes)
      return yield* new ImportInvalid({ reason: "Limit" })
    if ((yield* hashBytes(bytes)) !== plan.sourceDigest)
      return yield* new ImportInvalid({ reason: "Conflict" })
    const source: Array<typeof SourceDescriptor.Type> = []
    const sourceChunks: Array<string> = []
    for (let offset = 0; offset < bytes.length; offset += SourceChunkBytes) {
      const chunk = bytes.subarray(offset, offset + SourceChunkBytes)
      source.push({ digest: yield* hashBytes(chunk), bytes: chunk.length })
      sourceChunks.push(
        yield* safe(Schema.encodeEffect(Schema.Uint8ArrayFromBase64)(chunk)),
      )
    }
    const pages: Array<typeof PageDescriptor.Type> = []
    const recordPages: Array<string> = []
    let pending: Array<S["Encoded"]> = []
    let first = 0
    let pendingWeight = 0
    const flush = Effect.fnUntraced(function* () {
      if (pending.length === 0) return
      const content = yield* decode(Schema.Json, {
        version: 1,
        operations: pending,
      })
      const pageText = canonicalJson(content)
      pages.push({
        digest: yield* sha256(pageText),
        bytes: byteLength(pageText),
        first,
        count: pending.length,
        weight: pendingWeight,
      })
      first += pending.length
      recordPages.push(pageText)
      pending = []
      pendingWeight = 0
    })
    for (const operation of operations) {
      const logicalWeight = weight(operation)
      if (
        !Number.isSafeInteger(logicalWeight) ||
        logicalWeight < 1 ||
        logicalWeight > 32
      )
        return yield* new ImportInvalid({ reason: "Limit" })
      const encoded = yield* safe(Schema.encodeEffect(Operation)(operation))
      const json = yield* decode(Schema.Json, {
        version: 1,
        operations: [...pending, encoded],
      })
      if (
        pendingWeight + logicalWeight > 32 ||
        byteLength(canonicalJson(json)) > OperationPageBytes
      )
        yield* flush()
      const single = yield* decode(Schema.Json, {
        version: 1,
        operations: [encoded],
      })
      if (byteLength(canonicalJson(single)) > OperationPageBytes)
        return yield* new ImportInvalid({ reason: "Limit" })
      pending.push(encoded)
      pendingWeight += logicalWeight
    }
    yield* flush()
    let applicationDescriptor: typeof ApplicationDescriptor.Type | undefined
    const applicationChunks: Array<string> = []
    if (application !== undefined) {
      const data = new TextEncoder().encode(application.text)
      if (data.length < 1 || data.length > ApplicationSliceBytes)
        return yield* new ImportInvalid({ reason: "Limit" })
      const chunks: Array<typeof SourceDescriptor.Type> = []
      for (
        let offset = 0;
        offset < data.length;
        offset += ApplicationChunkBytes
      ) {
        const chunk = data.subarray(offset, offset + ApplicationChunkBytes)
        chunks.push({ digest: yield* hashBytes(chunk), bytes: chunk.length })
        applicationChunks.push(
          yield* safe(Schema.encodeEffect(Schema.Uint8ArrayFromBase64)(chunk)),
        )
      }
      applicationDescriptor = yield* decode(ApplicationDescriptor, {
        sourceDigest: application.sourceDigest,
        sourcePlanDigest: application.sourcePlanDigest,
        digest: yield* hashBytes(data, "SHA-512"),
        bytes: data.length,
        targetCount: application.targetCount,
        chunks,
      })
    }
    const body = yield* decode(PagedManifestBody, {
      format: "chad-prepared-import",
      version: 1,
      workspaceId: plan.settings.workspaceId,
      importId: plan.settings.importId,
      sourceId: plan.settings.sourceId,
      sourceDigest: plan.sourceDigest,
      normalizedPlanDigest: plan.planDigest,
      exportedAt: Date.parse(plan.envelope.provenance.exportedAt),
      sourceBytes: bytes.length,
      source,
      pages,
      totalOperations: first,
      coverage: {
        operationalTables: plan.operationalTables,
        historicalTables: plan.historicalTables,
        mappedTables,
      },
      ...(applicationDescriptor === undefined
        ? {}
        : { application: applicationDescriptor }),
    })
    const manifest = yield* parseManifest({
      ...body,
      planDigest: yield* sha256(canonicalJson(body)),
    })
    return { manifest, sourceChunks, recordPages, applicationChunks }
  })
  const begin = Effect.fnUntraced(function* (raw: unknown) {
    const manifest = yield* parseManifest(raw)
    const owner = identity(manifest)
    yield* (yield* ImportAuthorization).authorize({
      purpose: "stage",
      ...owner,
    })
    const state = yield* (yield* ImportGate).acquire(owner)
    if (state.phase !== "Staging")
      return yield* new ImportInvalid({ reason: "Blocked" })
    yield* immutable(manifest, "manifest", manifest)
    yield* safe(
      (yield* ImportArchive).register({
        workspaceId: manifest.workspaceId,
        importId: manifest.importId,
        source: {
          archiveVersion: 1,
          sourceId: manifest.sourceId,
          sourceVersion: manifest.sourceDigest,
          exportedAt: manifest.exportedAt,
          metadata: {
            _tag: "Json",
            content: {
              format: manifest.format,
              planDigest: manifest.planDigest,
              sourceBytes: manifest.sourceBytes,
              sourceChunks: manifest.source.length,
            },
          },
        },
      }),
    )
    return { ...owner, operationalMigrationComplete: false }
  })
  const putSource = Effect.fnUntraced(function* (raw: unknown) {
    const input = yield* decode(SourceInput, raw)
    const manifest = yield* load(
      {
        workspaceId: input.workspaceId,
        importId: input.importId,
        planDigest: input.planDigest,
      },
      "stage",
    )
    const descriptor = manifest.source[input.index]
    if (descriptor === undefined)
      return yield* new ImportInvalid({ reason: "Limit" })
    const previous = manifest.source[input.index - 1]
    if (previous !== undefined)
      yield* requireMarker(
        manifest,
        `uploaded/${input.index - 1}`,
        previous.digest,
      )
    const bytes = yield* safe(
      Schema.decodeEffect(Schema.Uint8ArrayFromBase64)(input.base64),
    )
    if (
      bytes.length !== descriptor.bytes ||
      (yield* hashBytes(bytes)) !== descriptor.digest
    ) {
      return yield* new ImportInvalid({ reason: "Conflict" })
    }
    const base64 = yield* safe(
      Schema.encodeEffect(Schema.Uint8ArrayFromBase64)(bytes),
    )
    yield* safe(
      (yield* ImportArchive).retain({
        workspaceId: manifest.workspaceId,
        importId: manifest.importId,
        sourceStore: "sqlite-envelope",
        record: {
          sourceKey: sourceKey(input.index),
          sourceVersion: manifest.sourceDigest,
          disposition: "source_metadata",
          payload: { _tag: "Bytes", base64 },
          provenance: {
            sourceStore: "sqlite-envelope",
            sourceKey: sourceKey(input.index),
            sourceVersion: manifest.sourceDigest,
            importId: manifest.importId,
          },
        },
      }),
    )
    yield* immutable(manifest, `uploaded/${input.index}`, {
      digest: descriptor.digest,
    })
    return { index: input.index, digest: descriptor.digest }
  })
  const putPage = Effect.fnUntraced(function* (raw: unknown) {
    const input = yield* decode(PageInput, raw)
    const manifest = yield* load(
      {
        workspaceId: input.workspaceId,
        importId: input.importId,
        planDigest: input.planDigest,
      },
      "stage",
    )
    yield* parsePage(manifest, input.index, input.text)
    yield* immutable(manifest, `page/${input.index}`, { text: input.text })
    return { index: input.index }
  })
  const putApplication = Effect.fnUntraced(function* (raw: unknown) {
    const input = yield* decode(SourceInput, raw)
    const owner = {
      workspaceId: input.workspaceId,
      importId: input.importId,
      planDigest: input.planDigest,
    }
    const manifest = yield* load(owner, "stage")
    const descriptor = manifest.application?.chunks[input.index]
    if (descriptor === undefined)
      return yield* new ImportInvalid({ reason: "Limit" })
    const data = yield* safe(
      Schema.decodeEffect(Schema.Uint8ArrayFromBase64)(input.base64),
    )
    if (
      data.length !== descriptor.bytes ||
      (yield* hashBytes(data)) !== descriptor.digest
    )
      return yield* new ImportInvalid({ reason: "Conflict" })
    const base64 = yield* safe(
      Schema.encodeEffect(Schema.Uint8ArrayFromBase64)(data),
    )
    yield* immutable(manifest, `application/${input.index}`, { base64 })
    return { index: input.index, digest: descriptor.digest }
  })
  const loadApplication = Effect.fnUntraced(function* (raw: unknown) {
    const owner = yield* decode(Address, raw)
    const manifest = yield* load(owner, "activate")
    const descriptor = manifest.application
    if (descriptor === undefined)
      return yield* new ImportInvalid({ reason: "Blocked" })
    const data = new Uint8Array(descriptor.bytes)
    let offset = 0
    for (const [index, chunk] of descriptor.chunks.entries()) {
      const stored = yield* read(owner, `application/${index}`)
      if (stored?.value?._tag !== "Json")
        return yield* new ImportInvalid({ reason: "Blocked" })
      const content = yield* decode(
        Schema.Struct({
          base64: Schema.String.check(
            Schema.isMaxLength(4 * Math.ceil(ApplicationChunkBytes / 3)),
          ),
        }),
        stored.value.content,
      )
      const bytes = yield* safe(
        Schema.decodeEffect(Schema.Uint8ArrayFromBase64)(content.base64),
      )
      if (
        bytes.length !== chunk.bytes ||
        (yield* hashBytes(bytes)) !== chunk.digest
      )
        return yield* new ImportInvalid({ reason: "Conflict" })
      data.set(bytes, offset)
      offset += bytes.length
    }
    if (
      offset !== descriptor.bytes ||
      (yield* hashBytes(data, "SHA-512")) !== descriptor.digest
    )
      return yield* new ImportInvalid({ reason: "Conflict" })
    const text = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(data),
      catch: () => new ImportInvalid({ reason: "Envelope" }),
    })
    return { manifest, text }
  })
  const verifySource = Effect.fnUntraced(function* (raw: unknown) {
    const input = yield* decode(Indexed, raw)
    const manifest = yield* load(
      {
        workspaceId: input.workspaceId,
        importId: input.importId,
        planDigest: input.planDigest,
      },
      "activate",
    )
    const descriptor = manifest.source[input.index]
    if (descriptor === undefined)
      return yield* new ImportInvalid({ reason: "Limit" })
    const lastSource = manifest.source.at(-1)
    if (lastSource === undefined)
      return yield* new ImportInvalid({ reason: "Conflict" })
    yield* requireMarker(
      manifest,
      `uploaded/${manifest.source.length - 1}`,
      lastSource.digest,
    )
    const previous = manifest.source[input.index - 1]
    if (previous !== undefined)
      yield* requireMarker(
        manifest,
        `verified/${input.index - 1}`,
        previous.digest,
      )
    const archive = yield* ImportArchive
    yield* safe(
      archive.seal({
        workspaceId: manifest.workspaceId,
        importId: manifest.importId,
      }),
    )
    const page = yield* safe(
      archive.exportPage({
        workspaceId: manifest.workspaceId,
        importId: manifest.importId,
        sourceStore: "sqlite-envelope",
        limit: 1,
        ...(input.index === 0 ? {} : { after: sourceKey(input.index - 1) }),
      }),
    )
    const record = page.items[0]
    if (
      page.items.length !== 1 ||
      record?.sourceKey !== sourceKey(input.index) ||
      record.sourceVersion !== manifest.sourceDigest ||
      record.payload._tag !== "Bytes" ||
      (input.index === manifest.source.length - 1) !== (page.next === null)
    ) {
      return yield* new ImportInvalid({ reason: "Conflict" })
    }
    const bytes = yield* safe(
      Schema.decodeEffect(Schema.Uint8ArrayFromBase64)(record.payload.base64),
    )
    if (
      bytes.length !== descriptor.bytes ||
      (yield* hashBytes(bytes)) !== descriptor.digest
    ) {
      return yield* new ImportInvalid({ reason: "Conflict" })
    }
    yield* immutable(manifest, `verified/${input.index}`, {
      digest: descriptor.digest,
    })
    return {
      nextCursor:
        input.index + 1 === manifest.source.length ? null : input.index + 1,
    }
  })
  const applyPage = Effect.fnUntraced(function* (raw: unknown) {
    const input = yield* decode(Indexed, raw)
    const manifest = yield* load(
      {
        workspaceId: input.workspaceId,
        importId: input.importId,
        planDigest: input.planDigest,
      },
      "activate",
    )
    const descriptor = manifest.pages[input.index]
    const lastSource = manifest.source.at(-1)
    if (descriptor === undefined || lastSource === undefined)
      return yield* new ImportInvalid({ reason: "Limit" })
    yield* requireMarker(
      manifest,
      `verified/${manifest.source.length - 1}`,
      lastSource.digest,
    )
    const previous = manifest.pages[input.index - 1]
    if (previous !== undefined)
      yield* requireMarker(
        manifest,
        `applied/${input.index - 1}`,
        previous.digest,
      )
    const stored = yield* read(manifest, `page/${input.index}`)
    if (stored?.value?._tag !== "Json")
      return yield* new ImportInvalid({ reason: "Blocked" })
    const content = yield* decode(
      Schema.Struct({ text: Schema.String }),
      stored.value.content,
    )
    const page = yield* parsePage(manifest, input.index, content.text)
    yield* (yield* ImportGate).beginActivation(identity(manifest))
    if ((yield* read(manifest, `applied/${input.index}`)) === null) {
      yield* (yield* PagedTargets).apply(identity(manifest), page.operations, {
        normalizedPlanDigest: manifest.normalizedPlanDigest,
        pageIndex: input.index,
        totalPages: manifest.pages.length,
        firstOperation: descriptor.first,
        totalOperations: manifest.totalOperations,
        manifest,
      })
      yield* immutable(manifest, `applied/${input.index}`, {
        digest: descriptor.digest,
      })
    } else {
      yield* requireMarker(
        manifest,
        `applied/${input.index}`,
        descriptor.digest,
      )
    }
    return {
      nextCursor:
        input.index + 1 === manifest.pages.length ? null : input.index + 1,
      operationalMigrationComplete: false,
      liveHandoverAuthorized: false,
    }
  })
  const applied = Effect.fnUntraced(function* (raw: unknown) {
    const owner = yield* decode(Address, raw)
    const manifest = yield* load(owner, "activate")
    const lastSource = manifest.source.at(-1)
    if (lastSource === undefined)
      return yield* new ImportInvalid({ reason: "Conflict" })
    yield* requireMarker(
      manifest,
      `verified/${manifest.source.length - 1}`,
      lastSource.digest,
    )
    const lastPage = manifest.pages.at(-1)
    if (lastPage !== undefined)
      yield* requireMarker(
        manifest,
        `applied/${manifest.pages.length - 1}`,
        lastPage.digest,
      )
    return {
      manifest,
      preparedPagesApplied: true,
      operationalMigrationComplete: false,
      liveHandoverAuthorized: false,
    }
  })
  return {
    Page,
    PagedTargets,
    prepare,
    parseManifest,
    begin,
    putSource,
    putPage,
    putApplication,
    loadApplication,
    verifySource,
    applyPage,
    applied,
  }
}
