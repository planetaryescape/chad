import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { $ } from "bun"

const swiftc = Bun.which("swiftc")
if (!swiftc) throw new Error("swiftc is required to run the nag planner tests")

const root = resolve(import.meta.dir, "..")
const scratch = await mkdtemp(join(tmpdir(), "chad-nag-planner-"))

try {
  const binary = join(scratch, "nag-planner-tests")
  await $`${swiftc} -parse-as-library ${join(root, "ios/NagPlanner.swift")} ${join(root, "scripts/NagPlannerTests.swift")} -o ${binary}`.cwd(
    root,
  )
  await $`${binary}`.cwd(root)
} finally {
  await rm(scratch, { recursive: true, force: true })
}
