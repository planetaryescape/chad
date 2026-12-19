import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Effect, FileSystem, Path, Schema } from "effect"

const Journal = Schema.Struct({
  dialect: Schema.Literal("sqlite"),
  entries: Schema.NonEmptyArray(
    Schema.Struct({
      idx: Schema.Int,
      tag: Schema.String.check(Schema.isPattern(/^[0-9]{4}_[a-zA-Z0-9_-]+$/)),
    }),
  ),
})

export class MigrationBuildError extends Schema.TaggedError<MigrationBuildError>()(
  "MigrationBuildError",
  { reason: Schema.Literals(["Journal", "Inventory", "StaleOutput"]) },
) {}

export const prepareMigrations = Effect.fn("prepareMigrations")(function* (
  source: string,
  output: string,
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const journal = yield* Schema.decodeEffect(Schema.fromJsonString(Journal))(
    yield* fs.readFileString(path.join(source, "meta", "_journal.json")),
  ).pipe(Effect.mapError(() => new MigrationBuildError({ reason: "Journal" })))
  const files = journal.entries.map((entry) => `${entry.tag}.sql`)
  if (
    new Set(files).size !== files.length ||
    journal.entries.some(
      (entry, index) =>
        entry.idx !== index ||
        !entry.tag.startsWith(`${String(index).padStart(4, "0")}_`),
    )
  )
    return yield* new MigrationBuildError({ reason: "Journal" })
  const observed = (yield* fs.readDirectory(source))
    .filter((name) => name.endsWith(".sql"))
    .sort()
  if (
    observed.length !== files.length ||
    observed.some((name, index) => name !== files[index])
  )
    return yield* new MigrationBuildError({ reason: "Inventory" })
  if (yield* fs.exists(output)) {
    const previous = yield* fs.readDirectory(output)
    if (previous.some((name) => !files.includes(name)))
      return yield* new MigrationBuildError({ reason: "StaleOutput" })
  }
  yield* fs.makeDirectory(output, { recursive: true })
  for (const name of files) {
    yield* fs.copyFile(path.join(source, name), path.join(output, name))
  }
  return files
})

if (import.meta.main) {
  BunRuntime.runMain(
    Effect.gen(function* () {
      const [source, output] = yield* Schema.decodeUnknownEffect(
        Schema.Tuple([Schema.NonEmptyString, Schema.NonEmptyString]),
      )(process.argv.slice(2))
      yield* prepareMigrations(source, output)
    }).pipe(Effect.provide(BunServices.layer)),
  )
}
