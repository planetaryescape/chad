import { readMigrationRecords } from "@alchemy.run/sql/Migrations"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effect } from "effect"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { DatabaseSync } from "node:sqlite"
import { expect, it } from "vitest"
import { prepareMigrations } from "../scripts/prepare-migrations.ts"

it("adds metadata defaults without changing existing task and note content", () => {
  const directory = fileURLToPath(new URL("../migrations", import.meta.url))
  const database = new DatabaseSync(":memory:", {
    enableDoubleQuotedStringLiterals: true,
  })
  try {
    const files = readdirSync(directory)
      .filter((file) => file.endsWith(".sql"))
      .sort()
    const migration = "0008_yummy_silver_centurion.sql"
    expect(files).toContain(migration)
    for (const file of files.filter((entry) => entry < migration))
      database.exec(readFileSync(join(directory, file), "utf8"))
    database.exec(`INSERT INTO workspace_tasks
      (id, title, description, project, priority, status, revision, sources, created_at, updated_at)
      VALUES ('old-task', 'Task', 'Description', NULL, 1, 'done', 4, '[]', 1, 2);
      INSERT INTO workspace_notes
      (id, title, body, project, state, revision, created_at, updated_at)
      VALUES ('old-note', 'Note', 'Body', NULL, 'active', 3, 1, 2);`)
    database.exec(readFileSync(join(directory, migration), "utf8"))
    expect(
      database
        .prepare(
          "SELECT title, description, revision, authored_by, handoff FROM workspace_tasks",
        )
        .get(),
    ).toMatchObject({
      title: "Task",
      description: "Description",
      revision: 4,
      authored_by: "unknown",
      handoff: "none",
    })
    expect(
      database
        .prepare(
          "SELECT title, body, revision, authored_by, handoff FROM workspace_notes",
        )
        .get(),
    ).toMatchObject({
      title: "Note",
      body: "Body",
      revision: 3,
      authored_by: "unknown",
      handoff: "none",
    })
    const tasks = database.prepare("SELECT * FROM workspace_tasks").all()
    const notes = database.prepare("SELECT * FROM workspace_notes").all()
    const credentials = "0009_client_credentials.sql"
    expect(files).toContain(credentials)
    database.exec(readFileSync(join(directory, credentials), "utf8"))
    expect(database.prepare("SELECT * FROM workspace_tasks").all()).toEqual(
      tasks,
    )
    expect(database.prepare("SELECT * FROM workspace_notes").all()).toEqual(
      notes,
    )
    expect(
      database
        .prepare("SELECT COUNT(*) AS count FROM client_credentials")
        .get(),
    ).toEqual({ count: 0 })
    const sync = "0010_task_schedule.sql"
    expect(files).toContain(sync)
    database.exec(readFileSync(join(directory, sync), "utf8"))
    expect(database.prepare("SELECT * FROM workspace_tasks").all()).toEqual(
      tasks.map((row) => ({ ...row, due_at: null, repeat: null })),
    )
    expect(database.prepare("SELECT * FROM workspace_notes").all()).toEqual(
      notes,
    )
  } finally {
    database.close()
  }
})

it("builds the unchanged journaled SQL into Alchemy-readable migration records", async () => {
  const directory = mkdtempSync(join(tmpdir(), "chad-migration-build-"))
  const source = fileURLToPath(new URL("../migrations", import.meta.url))
  const output = join(directory, "sql")
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const original = yield* readMigrationRecords(source).pipe(Effect.flip)
        expect(original._tag).toBe("DrizzleV0LayoutError")
        const files = yield* prepareMigrations(source, output)
        const records = yield* readMigrationRecords(output)
        expect(records.map((record) => record.name)).toEqual(files)
        expect(files.length).toBeGreaterThan(0)
        for (const name of files) {
          expect(readFileSync(join(output, name))).toEqual(
            readFileSync(join(source, name)),
          )
        }
        expect(existsSync(join(output, "meta"))).toBe(false)
        expect(yield* prepareMigrations(source, output)).toEqual(files)
        expect(yield* readMigrationRecords(output)).toEqual(records)
      }).pipe(Effect.provide(NodeServices.layer)),
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

it("refuses invalid journals, incomplete inventory and stale generated output", async () => {
  const directory = mkdtempSync(join(tmpdir(), "chad-migration-invalid-"))
  const source = join(directory, "source")
  const output = join(directory, "sql")
  const name = "0000_initial.sql"
  mkdirSync(join(source, "meta"), { recursive: true })
  writeFileSync(
    join(source, "meta", "_journal.json"),
    JSON.stringify({
      dialect: "sqlite",
      entries: [{ idx: 0, tag: "0000_initial" }],
    }),
  )
  writeFileSync(join(source, name), "CREATE TABLE example (id TEXT);")
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* prepareMigrations(source, output)
        const journalPath = join(source, "meta", "_journal.json")
        const journal = readFileSync(journalPath, "utf8")
        writeFileSync(
          journalPath,
          JSON.stringify({
            dialect: "sqlite",
            entries: [{ idx: 1, tag: "0000_initial" }],
          }),
        )
        expect(
          yield* prepareMigrations(source, output).pipe(Effect.flip),
        ).toMatchObject({ reason: "Journal" })
        writeFileSync(journalPath, journal)
        writeFileSync(join(source, "0001_unjournaled.sql"), "SELECT 1;")
        expect(
          yield* prepareMigrations(source, output).pipe(Effect.flip),
        ).toMatchObject({ reason: "Inventory" })
        rmSync(join(source, "0001_unjournaled.sql"))
        writeFileSync(join(output, "0001_stale.sql"), "SELECT 1;")
        expect(
          yield* prepareMigrations(source, output).pipe(Effect.flip),
        ).toMatchObject({ reason: "StaleOutput" })
        rmSync(join(output, "0001_stale.sql"))
        rmSync(join(source, name))
        expect(
          yield* prepareMigrations(source, output).pipe(Effect.flip),
        ).toMatchObject({ reason: "Inventory" })
        expect(readFileSync(join(output, name), "utf8")).toBe(
          "CREATE TABLE example (id TEXT);",
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
