import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import * as semver from "semver"
import { Schema } from "effect"

const Manifest = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Schema.String),
  peerDependencies: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.String),
  ),
  peerDependenciesMeta: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Struct({ optional: Schema.optionalKey(Schema.Boolean) }),
    ),
  ),
})
type Manifest = typeof Manifest.Type
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Manifest))

const root = resolve(process.argv[2] ?? ".")
const seen = new Set<string>()
const failures: Array<string> = []
const manifest = (path: string): Manifest => decode(readFileSync(path, "utf8"))
const peer = (directory: string, name: string): Manifest | undefined => {
  let current = directory
  for (;;) {
    const path = join(current, "node_modules", name, "package.json")
    if (existsSync(path)) return manifest(path)
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}
const visit = (modules: string): void => {
  if (!existsSync(modules)) return
  for (const entry of readdirSync(modules, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue
    const path = join(modules, entry.name)
    if (entry.name.startsWith("@")) {
      visit(path)
      continue
    }
    const file = join(path, "package.json")
    if (!existsSync(file)) continue
    const directory = realpathSync(path)
    if (seen.has(directory)) continue
    seen.add(directory)
    const pkg = manifest(file)
    for (const [name, range] of Object.entries(pkg.peerDependencies ?? {})) {
      const installed = peer(directory, name)
      if (
        installed === undefined &&
        pkg.peerDependenciesMeta?.[name]?.optional === true
      ) {
        continue
      }
      if (
        installed?.version === undefined ||
        !semver.satisfies(installed.version, range)
      ) {
        failures.push(
          `${pkg.name}@${pkg.version}: ${name}@${range}, installed ${installed?.version ?? "nothing"}`,
        )
      }
    }
    visit(join(directory, "node_modules"))
  }
}
visit(join(root, "node_modules"))
if (failures.length > 0) {
  console.error(failures.join("\n"))
  process.exitCode = 1
} else {
  console.log(`Peer dependencies verified: ${root} (${seen.size} packages)`)
}
