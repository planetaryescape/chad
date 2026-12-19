import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const source = fileURLToPath(new URL("..", import.meta.url))
const parent = join(homedir(), ".cache/chad/cloud-compatibility")
mkdirSync(parent, { recursive: true })
const fixture = mkdtempSync(join(parent, "released-effect-"))
const entries = [
  "src",
  "test",
  "scripts",
  "skills",
  "starter-skills",
  "assets",
  "bin",
  "deploy",
  "docs",
  "proof",
  "vendor",
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "tsconfig.json",
  "tsconfig.build.json",
  "tsdown.config.ts",
  "vitest.config.ts",
  "Dockerfile",
  ".oxlintrc.json",
  ".prettierrc.json",
  ".prettierignore",
]

for (const entry of entries) {
  cpSync(join(source, entry), join(fixture, entry), { recursive: true })
}

mkdirSync(join(fixture, "cloud"))
for (const entry of ["package.json", "bunfig.toml"]) {
  cpSync(join(source, "cloud", entry), join(fixture, "cloud", entry))
}
writeFileSync(join(fixture, ".gitignore"), "node_modules/\ndist/\nplugins/\n")

console.log(`Compatibility fixture: ${fixture}`)

const run = (command: string, args: ReadonlyArray<string>) => {
  console.log(`Running: ${command} ${args.join(" ")}`)
  const result = spawnSync(command, args, {
    cwd: fixture,
    stdio: "inherit",
  })
  if (result.error !== undefined) {
    throw result.error
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1)
  }
}

run("git", ["init", "--quiet"])
run("bun", ["install", "--frozen-lockfile"])
run("bun", ["scripts/check-peers.ts"])
run("bun", ["run", "build"])
run("bun", ["run", "tsc", "--noEmit"])
run("bun", ["run", "test"])
console.log(`Released Effect compatibility passed: ${fixture}`)
run("bun", ["run", "vitest", "run", "--config", "proof/cloud/vitest.config.ts"])
run("bun", [join(fixture, "scripts/cloud-provider-compatibility.ts")])
