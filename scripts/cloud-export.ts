import {
  closeSync,
  fsyncSync,
  openSync,
  realpathSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs"
import { basename, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"

type Cell =
  | { readonly type: "null" }
  | { readonly type: "text"; readonly value: string }
  | { readonly type: "integer"; readonly value: string }
  | { readonly type: "real"; readonly value: number }
  | { readonly type: "blob"; readonly value: string }
  | { readonly type: "text-chunks"; readonly chunks: ReadonlyArray<string> }
  | { readonly type: "blob-chunks"; readonly chunks: ReadonlyArray<string> }

interface SourceSchema {
  readonly type: string
  readonly name: string
  readonly tableName: string
  readonly sql: string | null
}

const bounds = {
  fileBytes: 64 * 1024 * 1024,
  rows: 100_000,
  tables: 256,
  rowBytes: 32 * 1024 * 1024,
  chunkBytes: 32768,
  durationMs: 30_000,
}

export type ExportResult =
  | {
      readonly ok: true
      readonly tables: number
      readonly rows: number
      readonly bytes: number
    }
  | {
      readonly ok: false
      readonly reason: "Approval" | "Source" | "Output" | "Snapshot" | "Limit"
    }

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`

function encode(value: null | number | bigint | string | Uint8Array): Cell {
  if (value === null) return { type: "null" }
  if (typeof value === "string") {
    if (Buffer.byteLength(value) <= bounds.chunkBytes)
      return { type: "text", value }
    const chunks: Array<string> = []
    let start = 0
    while (start < value.length) {
      let end = Math.min(start + 8192, value.length)
      const last = value.charCodeAt(end - 1)
      if (end < value.length && last >= 0xd800 && last <= 0xdbff) end--
      chunks.push(value.slice(start, end))
      start = end
    }
    return { type: "text-chunks", chunks }
  }
  if (typeof value === "bigint")
    return { type: "integer", value: String(value) }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Snapshot")
    return { type: "real", value }
  }
  if (value.length * 2 <= bounds.chunkBytes)
    return { type: "blob", value: Buffer.from(value).toString("hex") }
  const chunks: Array<string> = []
  for (let offset = 0; offset < value.length; offset += bounds.chunkBytes / 2)
    chunks.push(
      Buffer.from(
        value.subarray(offset, offset + bounds.chunkBytes / 2),
      ).toString("hex"),
    )
  return { type: "blob-chunks", chunks }
}

export function exportSqlite(input: {
  readonly source: string
  readonly output: string
  readonly approved: boolean
}): ExportResult {
  if (!input.approved) return { ok: false, reason: "Approval" }
  let source: string
  try {
    source = realpathSync(input.source)
    if (!statSync(source).isFile() || source === resolve(input.output)) {
      return { ok: false, reason: "Source" }
    }
  } catch {
    return { ok: false, reason: "Source" }
  }
  let fd: number
  try {
    fd = openSync(input.output, "wx", 0o600)
  } catch {
    return { ok: false, reason: "Output" }
  }
  let db: DatabaseSync | undefined
  let complete = false
  let result: ExportResult = { ok: false, reason: "Snapshot" }
  try {
    const started = Date.now()
    let rowCount = 0
    let bytes = 0
    const check = () => {
      if (
        Date.now() - started > bounds.durationMs ||
        rowCount > bounds.rows ||
        bytes > bounds.fileBytes
      ) {
        throw new Error("Limit")
      }
    }
    const write = (text: string) => {
      const buffer = Buffer.from(text)
      bytes += buffer.byteLength
      check()
      let offset = 0
      while (offset < buffer.length) {
        const written = writeSync(
          fd,
          buffer,
          offset,
          Math.min(32768, buffer.length - offset),
        )
        if (written === 0) throw new Error("Output")
        offset += written
      }
    }
    db = new DatabaseSync(source, { readOnly: true, timeout: 1000 })
    db.exec("PRAGMA query_only = ON; BEGIN")
    const schemaRows = db
      .prepare(
        "SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name",
      )
      .iterate()
    const schema: Array<SourceSchema> = []
    for (const row of schemaRows) {
      if (
        typeof row.type !== "string" ||
        typeof row.name !== "string" ||
        typeof row.tbl_name !== "string" ||
        (row.sql !== null && typeof row.sql !== "string")
      )
        throw new Error("Snapshot")
      const entry = {
        type: row.type,
        name: row.name,
        tableName: row.tbl_name,
        sql: row.sql,
      }
      check()
      if (schema.length >= 4096) throw new Error("Limit")
      schema.push(entry)
    }
    const tableSchemas = schema.filter((entry) => entry.type === "table")
    if (tableSchemas.length > bounds.tables) throw new Error("Limit")
    let listedTables = 0
    for (const table of db.prepare("PRAGMA table_list").iterate()) {
      listedTables++
      check()
      if (listedTables > 4098) throw new Error("Limit")
      if (
        typeof table.type !== "string" ||
        !["table", "view", "shadow", "virtual"].includes(table.type)
      ) {
        throw new Error("Snapshot")
      }
      if (table.type === "virtual") throw new Error("Snapshot")
    }
    if (listedTables === 0) throw new Error("Snapshot")
    const sqliteVersion = db
      .prepare("SELECT sqlite_version() AS version")
      .get()?.version
    const userVersion = db.prepare("PRAGMA user_version").get()?.user_version
    const schemaVersion = db
      .prepare("PRAGMA schema_version")
      .get()?.schema_version
    if (
      typeof sqliteVersion !== "string" ||
      typeof userVersion !== "number" ||
      typeof schemaVersion !== "number"
    )
      throw new Error("Snapshot")
    const header = JSON.stringify({
      format: "chad-sqlite-export",
      version: 1,
      provenance: {
        sourceFile: basename(source),
        exportedAt: new Date().toISOString(),
        sqliteVersion,
        userVersion,
        schemaVersion,
        snapshot: "sqlite-read-transaction",
      },
      schema,
    })
    write(`${header.slice(0, -1)},"tables":[`)
    let tableCount = 0
    for (const table of tableSchemas) {
      check()
      const order =
        table.name === "cluster_messages" ? " ORDER BY rowid ASC" : ""
      const statement = db.prepare(`SELECT * FROM ${quote(table.name)}${order}`)
      statement.setReadBigInts(true)
      const columns = statement.columns().map((column) => column.name)
      if (tableCount > 0) write(",")
      write(
        `{"name":${JSON.stringify(table.name)},"columns":${JSON.stringify(columns)},"records":[`,
      )
      let recordBytes = 0
      let tableRows = 0
      for (const row of statement.iterate()) {
        const record = columns.map((column) => {
          const value = row[column]
          if (value === undefined) throw new Error("Snapshot")
          return encode(value)
        })
        const json = JSON.stringify(record)
        const size = Buffer.byteLength(json)
        if (size > bounds.rowBytes) throw new Error("Limit")
        rowCount++
        recordBytes += size
        check()
        if (tableRows > 0) write(",")
        write(json)
        tableRows++
      }
      write(`],"rowCount":${tableRows},"recordBytes":${recordBytes}}`)
      tableCount++
    }
    write("]}")
    check()
    db.exec("ROLLBACK")
    fsyncSync(fd)
    complete = true
    result = {
      ok: true,
      tables: tableCount,
      rows: rowCount,
      bytes,
    }
  } catch (error) {
    if (error instanceof Error && error.message === "Limit")
      result = { ok: false, reason: "Limit" }
  } finally {
    for (const release of [
      () => db?.close(),
      () => closeSync(fd),
      () => {
        if (!complete) rmSync(input.output, { force: true })
      },
    ]) {
      try {
        release()
      } catch {
        result = { ok: false, reason: "Output" }
      }
    }
  }
  return result
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const [sourceFlag, source, outputFlag, output, approval] = args
  if (
    args.length !== 5 ||
    sourceFlag !== "--source" ||
    !source ||
    outputFlag !== "--output" ||
    !output ||
    approval !== "--owner-approved"
  ) {
    console.error(
      "Usage: cloud-export.ts --source FILE --output NEW_PRIVATE_FILE --owner-approved",
    )
    process.exitCode = 1
  } else {
    const result = exportSqlite({ source, output, approved: true })
    console.log(JSON.stringify(result))
    if (!result.ok) process.exitCode = 1
  }
}
