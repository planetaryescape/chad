import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { Effect, Exit, Schema } from "effect"
import { Prompt } from "effect/ai"
import { expect, it } from "vitest"
import { exportSqlite } from "../../scripts/cloud-export.ts"
import { parseExport, previewImport } from "../src/import/Preview.ts"
import { planImport } from "../src/import/Plan.ts"
import { decodeHistoryChunks } from "../src/import/Source.ts"

it("exports an approved disposable SQLite file losslessly and privately without modifying it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chad-export-fixture-"))
  try {
    const source = join(dir, "fixture.sqlite")
    const output = join(dir, "export.json")
    const db = new DatabaseSync(source)
    db.exec(
      "CREATE TABLE sessions (id INTEGER PRIMARY KEY, value TEXT, bytes BLOB, optional TEXT, real REAL)",
    )
    const insert = db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)")
    insert.setReadBigInts(true)
    insert.run(
      9223372036854775807n,
      "fixture private text",
      Uint8Array.from([0, 255]),
      null,
      1.25,
    )
    db.close()
    const before = readFileSync(source)
    expect(exportSqlite({ source, output, approved: false })).toEqual({
      ok: false,
      reason: "Approval",
    })
    expect(existsSync(output)).toBe(false)
    expect(exportSqlite({ source, output, approved: true })).toMatchObject({
      ok: true,
      tables: 1,
      rows: 1,
    })
    expect(statSync(output).mode & 0o777).toBe(0o600)
    expect(readFileSync(source)).toEqual(before)
    const text = readFileSync(output, "utf8")
    const envelope = await Effect.runPromise(parseExport(text))
    const cliOutput = join(dir, "bun-cli-export.json")
    const cli = execFileSync(
      "bun",
      [
        fileURLToPath(
          new URL("../../scripts/cloud-export.ts", import.meta.url),
        ),
        "--source",
        source,
        "--output",
        cliOutput,
        "--owner-approved",
      ],
      { encoding: "utf8", timeout: 10000 },
    )
    const summary: unknown = JSON.parse(cli)
    expect(summary).toMatchObject({ ok: true, tables: 1, rows: 1 })
    expect(cli).not.toContain("fixture private text")
    expect(statSync(cliOutput).mode & 0o777).toBe(0o600)
    expect(
      (await Effect.runPromise(parseExport(readFileSync(cliOutput, "utf8"))))
        .tables,
    ).toEqual(envelope.tables)
    expect(readFileSync(source)).toEqual(before)
    expect(envelope.tables[0]?.records[0]).toEqual([
      { type: "integer", value: "9223372036854775807" },
      { type: "text", value: "fixture private text" },
      { type: "blob", value: "00ff" },
      { type: "null" },
      { type: "real", value: 1.25 },
    ])
    expect(
      (await Effect.runPromise(previewImport(text))).cloudWritesAllowed,
    ).toBe(false)
    expect(exportSqlite({ source, output, approved: true })).toEqual({
      ok: false,
      reason: "Output",
    })
    expect(readFileSync(output, "utf8")).toBe(text)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it("removes failed output when a fixture exceeds the encoded row budget", () => {
  const dir = mkdtempSync(join(tmpdir(), "chad-export-limit-"))
  try {
    const source = join(dir, "fixture.sqlite")
    const output = join(dir, "export.json")
    const db = new DatabaseSync(source)
    db.exec("CREATE TABLE sessions (value TEXT)")
    db.prepare("INSERT INTO sessions VALUES (?)").run(
      "x".repeat(32 * 1024 * 1024),
    )
    db.close()
    const before = readFileSync(source)
    expect(exportSqlite({ source, output, approved: true })).toEqual({
      ok: false,
      reason: "Limit",
    })
    expect(existsSync(output)).toBe(false)
    expect(readFileSync(source)).toEqual(before)
    const virtual = new DatabaseSync(source)
    virtual.exec(
      "CREATE /* fixture */ VIRTUAL TABLE source_virtual USING fts5(value)",
    )
    virtual.close()
    const withVirtual = readFileSync(source)
    expect(exportSqlite({ source, output, approved: true })).toEqual({
      ok: false,
      reason: "Snapshot",
    })
    expect(existsSync(output)).toBe(false)
    expect(readFileSync(source)).toEqual(withVirtual)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30000)

it("retains unknown tables in the snapshot while refusing complete coverage", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chad-export-unknown-"))
  try {
    const source = join(dir, "fixture.sqlite")
    const output = join(dir, "export.json")
    const db = new DatabaseSync(source)
    db.exec(
      'CREATE TABLE "unknown table" (value BLOB); INSERT INTO "unknown table" VALUES (x\'00\')',
    )
    db.close()
    expect(exportSqlite({ source, output, approved: true }).ok).toBe(true)
    const result = await Effect.runPromiseExit(
      previewImport(readFileSync(output, "utf8")),
    )
    expect(Exit.isFailure(result)).toBe(true)
    const envelope = await Effect.runPromise(
      parseExport(readFileSync(output, "utf8")),
    )
    expect(envelope.tables[0]?.name).toBe("unknown table")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it("streams a full 10 MiB image through Bun export, planning and bounded persisted history chunks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chad-export-current-"))
  try {
    const source = join(dir, "fixture.sqlite")
    const output = join(dir, "export.json")
    const db = new DatabaseSync(source)
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, thread TEXT NOT NULL, created_at INTEGER NOT NULL,
        kind TEXT, ended_at INTEGER, environment TEXT, system TEXT, chunks TEXT,
        generation INTEGER NOT NULL DEFAULT 0, fingerprint TEXT,
        last_message_id TEXT, last_message_at INTEGER, tasks TEXT NOT NULL DEFAULT '[]'
      ) STRICT;
      CREATE TABLE plugin_kv_todos (id TEXT PRIMARY KEY, value BLOB NOT NULL, value_type INTEGER NOT NULL);
      CREATE TABLE session_messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, message TEXT NOT NULL) STRICT;
    `)
    db.prepare(
      "INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      "session-1",
      "discord:123",
      1,
      "thread",
      null,
      JSON.stringify({ fixture: "environment" }),
      "system",
      JSON.stringify({ plugin: "chunk" }),
      2,
      "fingerprint",
      null,
      null,
      "[]",
    )
    db.prepare("INSERT INTO plugin_kv_todos VALUES (?, ?, ?)").run(
      "workspace",
      new TextEncoder().encode(JSON.stringify({ version: 1, tasks: [] })),
      0,
    )
    const image = new Uint8Array(10 * 1024 * 1024).fill(255)
    const message = Schema.encodeSync(Schema.toCodecJson(Prompt.Message))(
      Prompt.userMessage({
        content: [Prompt.filePart({ mediaType: "image/png", data: image })],
      }),
    )
    db.prepare(
      "INSERT INTO session_messages (session_id, message) VALUES (?, ?)",
    ).run("session-1", JSON.stringify(message))
    db.close()
    const before = readFileSync(source)
    const cli = execFileSync(
      "bun",
      [
        fileURLToPath(
          new URL("../../scripts/cloud-export.ts", import.meta.url),
        ),
        "--source",
        source,
        "--output",
        output,
        "--owner-approved",
      ],
      { encoding: "utf8", timeout: 30000 },
    )
    expect(JSON.parse(cli)).toMatchObject({ ok: true, tables: 4, rows: 4 })
    expect(readFileSync(source)).toEqual(before)
    expect(statSync(output).mode & 0o777).toBe(0o600)
    const plan = await Effect.runPromise(
      planImport(readFileSync(output, "utf8"), {
        workspaceId: "workspace",
        importId: "fixture",
        sourceId: "fixture",
        sessions: [
          {
            sessionId: "session-1",
            machineId: "machine-1",
            connectionId: "discord",
            actorId: "owner",
          },
        ],
        timers: [],
        connector: null,
        namespaces: [],
        retained: [],
      }),
    )
    expect(plan.source.sessions[0]).toMatchObject({
      id: "session-1",
      generation: 2,
    })
    expect(plan.sessions[0]?.context).toEqual({
      history: [message],
      environment: { fixture: "environment" },
      system: "system",
    })
    expect(plan.workspace?.tasks).toEqual([])
    expect(plan.sourceReady).toBe(true)
    expect(plan.sessions[0]?.historyChunks.length).toBeGreaterThan(500)
    expect(
      plan.sessions[0]?.historyChunks.every(
        (chunk) => chunk.base64.length <= 32768,
      ),
    ).toBe(true)
    const restored = await Effect.runPromise(
      decodeHistoryChunks(plan.sessions[0]?.historyChunks),
    )
    expect(restored).toEqual(plan.sessions[0]?.context)
    expect(restored.history).toEqual([message])
    expect(plan.operationalTables.map((table) => table.table)).toEqual([
      "plugin_kv_todos",
      "session_messages",
      "sessions",
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
