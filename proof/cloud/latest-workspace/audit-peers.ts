import { readFile, readdir, realpath, stat, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { Schema } from "effect"
import { satisfies } from "semver"

const Manifest = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  peerDependencies: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.String),
  ),
  peerDependenciesMeta: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        optional: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  ),
})
type Manifest = typeof Manifest.Type
const manifests = new Map<string, Manifest>()
const physicalResolutions: Array<{
  requester: string
  name: string
  path: string
  version: string
}> = []
const missing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT"

const load = async (path: string) => {
  const raw: unknown = JSON.parse(await readFile(path, "utf8"))
  return Schema.decodeUnknownSync(Manifest)(raw)
}

const collectPackage = async (path: string): Promise<void> => {
  const canonical = await realpath(path)
  if (manifests.has(canonical)) return
  try {
    manifests.set(canonical, await load(join(canonical, "package.json")))
    await collectNodeModules(join(canonical, "node_modules"))
  } catch (error) {
    if (!missing(error)) throw error
  }
}

const collectNodeModules = async (path: string): Promise<void> => {
  let entries
  try {
    entries = await readdir(path, { withFileTypes: true })
  } catch (error) {
    if (missing(error)) return
    throw error
  }
  for (const entry of entries) {
    if (entry.name === ".bun") {
      for (const cached of await readdir(join(path, entry.name), {
        withFileTypes: true,
      })) {
        if (cached.isDirectory())
          await collectNodeModules(
            join(path, entry.name, cached.name, "node_modules"),
          )
      }
    } else if (entry.name.startsWith("@")) {
      for (const child of await readdir(join(path, entry.name))) {
        await collectPackage(join(path, entry.name, child))
      }
    } else if (
      !entry.name.startsWith(".") &&
      (entry.isDirectory() || entry.isSymbolicLink())
    ) {
      await collectPackage(join(path, entry.name))
    }
  }
}

const resolvePeer = async (
  path: string,
  name: string,
): Promise<Manifest | null> => {
  let current = path
  while (true) {
    const candidate = join(current, "node_modules", name, "package.json")
    try {
      if ((await stat(candidate)).isFile()) {
        const installed = await load(candidate)
        if (name === "rolldown" || name === "typescript") {
          physicalResolutions.push({
            requester: path,
            name,
            path: await realpath(candidate),
            version: installed.version,
          })
        }
        return installed
      }
    } catch (error) {
      if (!missing(error)) throw error
    }
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

await collectNodeModules(resolve("node_modules"))
const failures: Array<{
  package: string
  peer: string
  declared: string
  installed: string | null
  optional: boolean
}> = []
let requiredChecks = 0
let optionalPresentChecks = 0
for (const [path, manifest] of manifests) {
  for (const [peer, declared] of Object.entries(
    manifest.peerDependencies ?? {},
  )) {
    const optional = manifest.peerDependenciesMeta?.[peer]?.optional === true
    const installed = await resolvePeer(path, peer)
    if (optional && installed === null) continue
    if (optional) optionalPresentChecks += 1
    else requiredChecks += 1
    if (installed === null || !satisfies(installed.version, declared)) {
      failures.push({
        package: `${manifest.name}@${manifest.version}`,
        peer,
        declared,
        installed: installed?.version ?? null,
        optional,
      })
    }
  }
  if (manifest.dependencies?.rolldown !== undefined) {
    const installed = await resolvePeer(path, "rolldown")
    if (
      installed === null ||
      !satisfies(installed.version, manifest.dependencies.rolldown)
    ) {
      failures.push({
        package: `${manifest.name}@${manifest.version}`,
        peer: "rolldown dependency",
        declared: manifest.dependencies.rolldown,
        installed: installed?.version ?? null,
        optional: false,
      })
    }
  }
}
const report = {
  manifests: manifests.size,
  requiredChecks,
  optionalPresentChecks,
  effectVersions: [
    ...new Set(
      [...manifests.values()]
        .filter((p) => p.name === "effect")
        .map((p) => p.version),
    ),
  ],
  distilledVersions: [
    ...new Set(
      [...manifests.values()]
        .filter((p) => p.name.startsWith("@distilled.cloud/"))
        .map((p) => `${p.name}@${p.version}`),
    ),
  ].sort(),
  failures,
  physicalResolutions,
}
await writeFile("peer-audit.json", JSON.stringify(report, null, 2))
console.log(JSON.stringify(report, null, 2))
if (failures.length > 0) process.exitCode = 1
