import { WorkerBundle } from "@alchemy.run/cloudflare/Workers/Sources/Rolldown"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as NodePath from "@effect/platform-node/NodePath"
import { Effect, FileSystem, Layer, Path } from "effect"

export const buildEntitiesProof = Effect.gen(function* () {
  const bundle = yield* WorkerBundle
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const output = yield* bundle.build({
    id: "EntitiesProofPool",
    main: path.resolve("test/fixtures/entities-worker.ts"),
    compatibility: { date: "2026-12-18", flags: ["nodejs_compat"] },
    entry: { kind: "external" },
    stack: { name: "chad-entities-proof", stage: "test" },
    extraOptions: {
      output: { codeSplitting: false, sourcemap: false },
    },
  })
  const entry = output.files[0]
  const file = path.resolve("dist/entities-proof.js")
  yield* fs.makeDirectory(path.dirname(file), { recursive: true })
  yield* fs.writeFileString(
    file,
    typeof entry.content === "string"
      ? entry.content
      : new TextDecoder().decode(entry.content),
  )
  return file
}).pipe(Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)))
