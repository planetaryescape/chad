import { Schema } from "effect"

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const Cell = Schema.Union([
  Schema.Struct({ type: Schema.Literal("null") }),
  Schema.Struct({ type: Schema.Literal("text"), value: Schema.String }),
  Schema.Struct({ type: Schema.Literal("integer"), value: Schema.String }),
  Schema.Struct({ type: Schema.Literal("real"), value: Schema.Number }),
  Schema.Struct({ type: Schema.Literal("blob"), value: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("text-chunks"),
    chunks: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("blob-chunks"),
    chunks: Schema.Array(Schema.String),
  }),
])

export const ExportEnvelope = Schema.Struct({
  format: Schema.Literal("chad-sqlite-export"),
  version: Schema.Literal(1),
  provenance: Schema.Struct({
    sourceFile: Schema.String,
    exportedAt: Schema.String,
    sqliteVersion: Schema.String,
    userVersion: Count,
    schemaVersion: Count,
    snapshot: Schema.Literal("sqlite-read-transaction"),
  }),
  schema: Schema.Array(
    Schema.Struct({
      type: Schema.String,
      name: Schema.String,
      tableName: Schema.String,
      sql: Schema.NullOr(Schema.String),
    }),
  ),
  tables: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      columns: Schema.Array(Schema.String),
      rowCount: Count,
      recordBytes: Count,
      records: Schema.Array(Schema.Array(Cell)),
    }),
  ),
})

export type ExportEnvelope = typeof ExportEnvelope.Type
export type Cell = typeof Cell.Type

export class ImportInvalid extends Schema.TaggedError<ImportInvalid>()(
  "ImportInvalid",
  {
    reason: Schema.Literals([
      "Envelope",
      "Inventory",
      "Limit",
      "Classification",
      "SourceSchema",
      "Authorization",
      "Conflict",
      "Blocked",
      "Target",
      "DestinationBusy",
    ]),
    unclassifiedTables: Schema.optionalKey(Count),
    unsupportedTables: Schema.optionalKey(Schema.Array(Schema.String)),
  },
) {}

export const limits = {
  fileBytes: 64 * 1024 * 1024,
  rows: 100_000,
  tables: 256,
  rowBytes: 32 * 1024 * 1024,
  chunkBytes: 32768,
  batchRows: 128,
}
