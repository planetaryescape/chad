import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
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
      dependencies: {
        alchemy: "2.0.0-beta.87",
        "@alchemy.run/effect-cluster": "2.0.0-beta.87",
        "@alchemy.run/cloudflare": "2.0.0-beta.87",
        "@effect/platform-node": "4.2.0",
        "@effect/platform-bun": "4.2.0",
        "@effect/sql-d1": "4.2.0",
        "@effect/sql-pg": "4.2.0",
        effect: "4.2.0",
        unenv: "2.0.0-rc.24",
      },
      devDependencies: {
        typescript: "6.0.3",
        "@types/node": "26.6.6",
        tsx: "4.23.16",
      },
    },
    null,
    2,
  ) + "\n",
)
writeFileSync(join(provider, "pnpm-workspace.yaml"), "packages: []\n")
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

run("pnpm", [
  "install",
  "--ignore-scripts",
  "--strict-peer-dependencies",
  "--config.minimumReleaseAge=0",
])
run(process.execPath, [
  "node_modules/typescript/bin/tsc",
  "--project",
  "tsconfig.json",
])
run(process.execPath, [
  "--import",
  "tsx",
  "--input-type=module",
  "--eval",
  'import { strict as assert } from "node:assert"; import { Layer } from "effect"; import { Default } from "./Occurrence.ts"; assert(Layer.isLayer(Default)); console.log("Alchemy Cloudflare pool imports without deployment");',
])
