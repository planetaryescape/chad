import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { $ } from "bun"

const swiftc = Bun.which("swiftc")
if (!swiftc)
  throw new Error("swiftc is required to run the voice support tests")

const root = resolve(import.meta.dir, "..")
const scratch = await mkdtemp(join(tmpdir(), "chad-voice-support-"))

try {
  const binary = join(scratch, "voice-support-tests")
  await $`${swiftc} -parse-as-library ${join(root, "ios/VoiceSupport.swift")} ${join(root, "scripts/VoiceSupportTests.swift")} -o ${binary}`.cwd(
    root,
  )
  await $`${binary}`.cwd(root)
} finally {
  await rm(scratch, { recursive: true, force: true })
}
