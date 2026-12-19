import { readMigrationRecords } from "@alchemy.run/sql/Migrations"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effect } from "effect"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"
import { prepareMigrations } from "../scripts/prepare-migrations.ts"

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
