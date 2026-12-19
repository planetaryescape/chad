import { spawnSync } from "node:child_process"
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const source = fileURLToPath(new URL("..", import.meta.url))
const parent = join(homedir(), ".cache/chad/cloud-compatibility")
mkdirSync(parent, { recursive: true })
const provider = mkdtempSync(join(parent, "alchemy-beta.87-"))
for (const entry of ["Occurrence.ts", "Protocol.ts", "tsconfig.json"]) {
  cpSync(join(source, "proof/cloud", entry), join(provider, entry))
}
writeFileSync(
  join(provider, "package.json"),
  JSON.stringify(
    {
      name: "chad-cloud-provider-compatibility",
      private: true,
      type: "module",
      dependencies: JSON.parse(
        readFileSync(join(source, "cloud/package.json"), "utf8"),
      ).dependencies,
      devDependencies: JSON.parse(
        readFileSync(join(source, "cloud/package.json"), "utf8"),
      ).devDependencies,
      overrides: JSON.parse(
        readFileSync(join(source, "cloud/package.json"), "utf8"),
      ).overrides,
    },
    null,
    2,
  ) + "\n",
)
cpSync(join(source, "cloud/bunfig.toml"), join(provider, "bunfig.toml"))
console.log(`Alchemy provider fixture: ${provider}`)

const run = (command: string, args: ReadonlyArray<string>) => {
  console.log(`Running: ${command} ${args.join(" ")}`)
  const result = spawnSync(command, args, {
    cwd: provider,
    stdio: "inherit",
  })
  if (result.error !== undefined) {
    throw result.error
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1)
  }
}

run("bun", ["install", "--ignore-scripts"])
run("bun", [join(source, "scripts/check-peers.ts"), provider])
run("node", ["node_modules/typescript/bin/tsc", "--project", "tsconfig.json"])
run("node", [
  "--import",
  "tsx",
  "--input-type=module",
  "--eval",
  'import { strict as assert } from "node:assert"; import { Layer } from "effect"; import { Default } from "./Occurrence.ts"; assert(Layer.isLayer(Default)); console.log("Alchemy Cloudflare pool imports without deployment");',
])
