import { readFile, readdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Schema } from "effect"
import ts from "typescript"

const Manifest = Schema.Struct({
  exports: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
})
const names = [
  "acme",
  "aws",
  "aws4signer",
  "cloudflare",
  "core",
  "iceberg",
  "s3",
]
const artifactRoot = process.argv[2] ?? "node_modules/.proof-artifacts"
const printer = ts.createPrinter({ removeComments: true })
const declarations = async (
  root: string,
  sub = "",
): Promise<Map<string, string>> => {
  const result = new Map<string, string>()
  for (const entry of await readdir(join(root, sub), { withFileTypes: true })) {
    const path = join(sub, entry.name)
    if (entry.isDirectory()) {
      for (const [name, text] of await declarations(root, path))
        result.set(name, text)
    } else if (entry.name.endsWith(".d.ts")) {
      const text = await readFile(join(root, path), "utf8")
      const source = ts.createSourceFile(
        path,
        text,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TS,
      )
      result.set(path, printer.printFile(source))
    }
  }
  return result
}

const reports = []
for (const name of names) {
  const before = join(artifactRoot, name, "1.0.0-rc.23", "package")
  const after = join(artifactRoot, name, "1.0.0-rc.24", "package")
  const oldManifest = Schema.decodeUnknownSync(Manifest)(
    JSON.parse(await readFile(join(before, "package.json"), "utf8")),
  )
  const newManifest = Schema.decodeUnknownSync(Manifest)(
    JSON.parse(await readFile(join(after, "package.json"), "utf8")),
  )
  const oldExports = Object.keys(oldManifest.exports ?? {})
  const newExports = Object.keys(newManifest.exports ?? {})
  const [oldDeclarations, newDeclarations] = await Promise.all([
    declarations(before),
    declarations(after),
  ])
  const changed = [...oldDeclarations.keys()].filter(
    (path) =>
      newDeclarations.has(path) &&
      oldDeclarations.get(path) !== newDeclarations.get(path),
  )
  const report = {
    name: `@distilled.cloud/${name}`,
    declarationsCompared: oldDeclarations.size,
    changed,
    exportsAdded: newExports.filter((key) => !oldExports.includes(key)),
    exportsRemoved: oldExports.filter((key) => !newExports.includes(key)),
  }
  reports.push(report)
  console.log(
    JSON.stringify({
      name: report.name,
      declarationsCompared: report.declarationsCompared,
      declarationsChanged: changed.length,
      exportsAdded: report.exportsAdded.length,
      exportsRemoved: report.exportsRemoved.length,
    }),
  )
}
await writeFile("api-comparison.json", JSON.stringify(reports, null, 2))
