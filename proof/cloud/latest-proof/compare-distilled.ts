import { createHash } from "node:crypto"
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Schema } from "effect"

const names = [
  "acme",
  "aws",
  "aws4signer",
  "cloudflare",
  "core",
  "iceberg",
  "s3",
]
const Metadata = Schema.Struct({
  dist: Schema.Struct({ tarball: Schema.String, unpackedSize: Schema.Number }),
})

const extract = async (name: string, version: string) => {
  const folder = join("node_modules", ".proof-artifacts", name, version)
  await mkdir(folder, { recursive: true })
  const response = await fetch(
    `https://registry.npmjs.org/@distilled.cloud%2F${name}/${version}`,
  )
  const metadata = Schema.decodeUnknownSync(Metadata)(await response.json())
  const tarball = await fetch(metadata.dist.tarball)
  if (!tarball.ok)
    throw new Error(`Cannot fetch public package ${name}@${version}`)
  const archive = join(folder, "package.tgz")
  await Bun.write(archive, await tarball.arrayBuffer())
  const extracted = Bun.spawnSync(["tar", "-xzf", archive, "-C", folder], {
    stdout: "pipe",
    stderr: "pipe",
  })
  if (extracted.exitCode !== 0)
    throw new Error(`Cannot extract ${name}@${version}`)
  return {
    folder: join(folder, "package"),
    unpackedSize: metadata.dist.unpackedSize,
  }
}

const files = async (root: string, sub = ""): Promise<Map<string, string>> => {
  const result = new Map<string, string>()
  for (const entry of await readdir(join(root, sub), { withFileTypes: true })) {
    const path = join(sub, entry.name)
    if (entry.isDirectory()) {
      for (const [name, digest] of await files(root, path))
        result.set(name, digest)
    } else if (/\.(?:ts|tsx|js|mjs|cjs)$/.test(entry.name)) {
      result.set(
        path,
        createHash("sha256")
          .update(await readFile(join(root, path)))
          .digest("hex"),
      )
    }
  }
  return result
}

const reports = []
for (const name of names) {
  const [before, after] = await Promise.all([
    extract(name, "1.0.0-rc.23"),
    extract(name, "1.0.0-rc.24"),
  ])
  const [oldFiles, newFiles] = await Promise.all([
    files(before.folder),
    files(after.folder),
  ])
  const changed = [...oldFiles.keys()].filter(
    (path) => newFiles.has(path) && newFiles.get(path) !== oldFiles.get(path),
  )
  const added = [...newFiles.keys()].filter((path) => !oldFiles.has(path))
  const removed = [...oldFiles.keys()].filter((path) => !newFiles.has(path))
  const report = {
    name: `@distilled.cloud/${name}`,
    oldCount: oldFiles.size,
    newCount: newFiles.size,
    oldUnpackedSize: before.unpackedSize,
    newUnpackedSize: after.unpackedSize,
    changed,
    added,
    removed,
  }
  reports.push(report)
  console.log(JSON.stringify(report))
}
await writeFile("distilled-comparison.json", JSON.stringify(reports, null, 2))
