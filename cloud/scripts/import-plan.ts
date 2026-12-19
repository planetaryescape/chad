import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Console, Effect, FileSystem, Path, Schema } from "effect"
import { ImportInvalid } from "../src/import/Envelope.ts"
import { prepareNativePagedImport } from "../src/import/Prepared.ts"

const main = Effect.gen(function* () {
  const [sourcePath, settingsPath, outputPath] =
    yield* Schema.decodeUnknownEffect(
      Schema.Tuple([
        Schema.NonEmptyString,
        Schema.NonEmptyString,
        Schema.NonEmptyString,
      ]),
    )(process.argv.slice(2)).pipe(
      Effect.mapError(() => new ImportInvalid({ reason: "Envelope" })),
    )
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  if (yield* fs.exists(outputPath))
    return yield* new ImportInvalid({ reason: "Conflict" })
  const text = yield* fs.readFileString(sourcePath)
  const settings = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.Json),
  )(yield* fs.readFileString(settingsPath)).pipe(
    Effect.mapError(() => new ImportInvalid({ reason: "Classification" })),
  )
  const prepared = yield* prepareNativePagedImport(text, settings)
  yield* fs.makeDirectory(outputPath, { mode: 0o700 })
  const owner = {
    workspaceId: prepared.manifest.workspaceId,
    importId: prepared.manifest.importId,
    planDigest: prepared.manifest.planDigest,
  }
  const write = (name: string, value: unknown) =>
    fs.writeFileString(path.join(outputPath, name), JSON.stringify(value), {
      flag: "wx",
      mode: 0o600,
    })
  for (const [index, base64] of prepared.sourceChunks.entries()) {
    yield* write(`source-${String(index).padStart(8, "0")}.json`, {
      ...owner,
      index,
      base64,
    })
  }
  for (const [index, page] of prepared.recordPages.entries()) {
    yield* write(`page-${String(index).padStart(8, "0")}.json`, {
      ...owner,
      index,
      text: page,
    })
  }
  for (const [index, base64] of prepared.applicationChunks.entries()) {
    yield* write(`application-${String(index).padStart(8, "0")}.json`, {
      ...owner,
      index,
      base64,
    })
  }
  yield* write("manifest.json", prepared.manifest)
  yield* Console.log(
    JSON.stringify({
      ...owner,
      sourceDigest: prepared.manifest.sourceDigest,
      normalizedPlanDigest: prepared.manifest.normalizedPlanDigest,
      sourceBytes: prepared.manifest.sourceBytes,
      sourceChunks: prepared.sourceChunks.length,
      operationPages: prepared.recordPages.length,
      operations: prepared.manifest.totalOperations,
      applicationChunks: prepared.applicationChunks.length,
      cloudWritesAllowed: false,
      liveHandoverAuthorized: false,
    }),
  )
})

BunRuntime.runMain(main.pipe(Effect.provide(BunServices.layer)))
