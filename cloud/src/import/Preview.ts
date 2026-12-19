import { Effect, Schema } from "effect"
import { ExportEnvelope, ImportInvalid, limits } from "./Envelope.ts"

const archiveTables = new Set([
  "sessions",
  "session_messages",
  "turns",
  "steers",
  "prompts",
  "commands",
  "session_updates",
  "notices",
  "timers",
  "core_discord_shards",
  "chad_meta",
  "effect_sql_migrations",
  "cluster_messages",
  "cluster_replies",
  "cluster_runners",
  "cluster_locks",
  "cluster_migrations",
  "cluster_runner_migrations",
  "sqlite_sequence",
  "sqlite_stat1",
  "sqlite_stat4",
])

export const RetainedArchive = Schema.Struct({
  table: Schema.String,
  expectedSql: Schema.NullOr(Schema.String),
  disposition: Schema.Literal("retained-archive"),
  reason: Schema.String.check(Schema.isMinLength(1)),
})

export type RetainedArchive = typeof RetainedArchive.Type

export interface ImportPreview {
  readonly kind: "archive-preview"
  readonly rows: number
  readonly recordBytes: number
  readonly retainedTables: number
  readonly preservationCoverage: "classified"
  readonly operationalMigrationComplete: false
  readonly cloudWritesAllowed: false
  readonly batches: ReadonlyArray<{
    readonly table: string
    readonly offset: number
    readonly count: number
    readonly destination: "importArchive"
  }>
}

export const parseExport = Effect.fnUntraced(function* (text: string) {
  if (new TextEncoder().encode(text).byteLength > limits.fileBytes) {
    return yield* new ImportInvalid({ reason: "Limit" })
  }
  const raw = yield* Effect.try({
    try: (): unknown => JSON.parse(text),
    catch: () => new ImportInvalid({ reason: "Envelope" }),
  })
  const envelope = yield* Schema.decodeUnknownEffect(ExportEnvelope, {
    onExcessProperty: "error",
  })(raw).pipe(Effect.mapError(() => new ImportInvalid({ reason: "Envelope" })))
  const names = new Set<string>()
  const schemaTables = envelope.schema.filter((entry) => entry.type === "table")
  if (
    envelope.tables.length > limits.tables ||
    envelope.schema.length > 4096 ||
    schemaTables.length !== envelope.tables.length ||
    new Set(schemaTables.map((entry) => entry.name)).size !==
      schemaTables.length ||
    !Number.isFinite(Date.parse(envelope.provenance.exportedAt))
  )
    return yield* new ImportInvalid({ reason: "Inventory" })
  let rows = 0
  for (const table of envelope.tables) {
    if (
      names.has(table.name) ||
      !schemaTables.some(
        (entry) => entry.name === table.name && entry.tableName === table.name,
      ) ||
      new Set(table.columns).size !== table.columns.length ||
      table.rowCount !== table.records.length
    )
      return yield* new ImportInvalid({ reason: "Inventory" })
    names.add(table.name)
    let bytes = 0
    for (const record of table.records) {
      if (record.length !== table.columns.length)
        return yield* new ImportInvalid({ reason: "Inventory" })
      for (const cell of record) {
        if (cell.type === "text-chunks" || cell.type === "blob-chunks") {
          if (
            cell.chunks.length === 0 ||
            cell.chunks.some(
              (chunk) =>
                new TextEncoder().encode(chunk).byteLength >
                  limits.chunkBytes ||
                (cell.type === "blob-chunks" &&
                  !/^(?:[0-9a-f]{2})*$/.test(chunk)),
            )
          ) {
            return yield* new ImportInvalid({ reason: "Inventory" })
          }
        }
        if (
          (cell.type === "integer" &&
            (cell.value.length > 20 ||
              !/^(0|-?[1-9][0-9]*)$/.test(cell.value))) ||
          (cell.type === "blob" && !/^(?:[0-9a-f]{2})*$/.test(cell.value)) ||
          (cell.type === "real" && !Number.isFinite(cell.value))
        )
          return yield* new ImportInvalid({ reason: "Inventory" })
        if (cell.type === "integer") {
          const integer = BigInt(cell.value)
          if (
            integer < -9223372036854775808n ||
            integer > 9223372036854775807n
          ) {
            return yield* new ImportInvalid({ reason: "Inventory" })
          }
        }
      }
      const size = new TextEncoder().encode(JSON.stringify(record)).byteLength
      if (size > limits.rowBytes)
        return yield* new ImportInvalid({ reason: "Limit" })
      bytes += size
    }
    if (bytes !== table.recordBytes)
      return yield* new ImportInvalid({ reason: "Inventory" })
    rows += table.rowCount
    if (rows > limits.rows) return yield* new ImportInvalid({ reason: "Limit" })
  }
  return envelope
})

export const previewImport = Effect.fnUntraced(function* (
  text: string,
  dispositions: unknown = [],
): Effect.fn.Return<ImportPreview, ImportInvalid> {
  const envelope = yield* parseExport(text)
  return yield* previewEnvelope(envelope, dispositions)
})

export const previewEnvelope = Effect.fnUntraced(function* (
  envelope: typeof ExportEnvelope.Type,
  dispositions: unknown = [],
): Effect.fn.Return<ImportPreview, ImportInvalid> {
  const retained = yield* Schema.decodeUnknownEffect(
    Schema.Array(RetainedArchive),
    { onExcessProperty: "error" },
  )(dispositions).pipe(
    Effect.mapError(() => new ImportInvalid({ reason: "Classification" })),
  )
  const overrides = new Map(retained.map((entry) => [entry.table, entry]))
  if (
    overrides.size !== retained.length ||
    retained.some(
      (entry) => !envelope.tables.some((table) => table.name === entry.table),
    )
  ) {
    return yield* new ImportInvalid({ reason: "Classification" })
  }
  const batches: Array<ImportPreview["batches"][number]> = []
  let rows = 0
  let recordBytes = 0
  let unclassifiedTables = 0
  for (const table of envelope.tables) {
    const disposition = overrides.get(table.name)
    const sourceSchema = envelope.schema.find(
      (entry) => entry.type === "table" && entry.name === table.name,
    )
    if (
      (!archiveTables.has(table.name) && !disposition) ||
      (disposition && disposition.expectedSql !== sourceSchema?.sql)
    ) {
      unclassifiedTables++
      continue
    }
    rows += table.rowCount
    recordBytes += table.recordBytes
    for (let offset = 0; offset < table.rowCount; offset += limits.batchRows) {
      batches.push({
        table: table.name,
        offset,
        count: Math.min(limits.batchRows, table.rowCount - offset),
        destination: "importArchive",
      })
    }
  }
  if (unclassifiedTables > 0) {
    return yield* new ImportInvalid({
      reason: "Classification",
      unclassifiedTables,
    })
  }
  return {
    kind: "archive-preview",
    rows,
    recordBytes,
    retainedTables: envelope.tables.length,
    preservationCoverage: "classified",
    operationalMigrationComplete: false,
    cloudWritesAllowed: false,
    batches,
  }
})
