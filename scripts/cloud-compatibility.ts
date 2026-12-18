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
const fixture = mkdtempSync(join(parent, "effect-4.2.0-"))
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

const workspace = readFileSync(
  join(source, "pnpm-workspace.yaml"),
  "utf8",
).replace(/file:vendor\/[a-z-]+\.tgz/g, '"4.2.0"')
writeFileSync(join(fixture, "pnpm-workspace.yaml"), workspace)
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
run("pnpm", [
  "install",
  "--ignore-scripts",
  "--strict-peer-dependencies",
  "--config.minimumReleaseAge=0",
])
run("pnpm", ["build"])
run("pnpm", ["exec", "tsc", "--noEmit"])
run("pnpm", ["test"])
console.log(`Effect 4.2.0 compatibility passed: ${fixture}`)
run("pnpm", [
  "exec",
  "vitest",
  "run",
  "--config",
  "proof/cloud/vitest.config.ts",
])
run(process.execPath, [
  join(fixture, "scripts/cloud-provider-compatibility.ts"),
])
