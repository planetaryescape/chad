import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { $ } from "bun"

const swiftc = Bun.which("swiftc")
if (!swiftc) throw new Error("swiftc is required to run the local store tests")

const root = resolve(import.meta.dir, "..")
const scratch = await mkdtemp(join(tmpdir(), "chad-local-store-"))

try {
  const binary = join(scratch, "local-store-tests")
  const sources = [
    "LocalTypes.swift",
    "LocalEnvelope.swift",
    "LocalEnvelopeFile.swift",
    "LocalStore.swift",
  ].map((name) => join(root, "ios", name))
  await $`${swiftc} -parse-as-library ${sources} ${join(root, "scripts/LocalStoreTests.swift")} -o ${binary}`.cwd(
    root,
  )
  await $`${binary}`.cwd(root)
} finally {
  await rm(scratch, { recursive: true, force: true })
}
