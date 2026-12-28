import { spawn } from "node:child_process"
import { readFileSync, readlinkSync } from "node:fs"
import {
  currentGateIdentity,
  GateError,
  waitForGuard,
} from "./executor-isolation-gate.ts"

const unsafeEnvironmentKeys: ReadonlyArray<string> = [
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_EXTRA_CA_CERTS",
  "NODE_REPL_EXTERNAL_MODULE",
  "BUN_OPTIONS",
  "BUN_CONFIG",
  "BUN_PRELOAD",
  "BUN_PRELOAD_CONFIG",
  "LD_PRELOAD",
  "LD_AUDIT",
  "LD_LIBRARY_PATH",
  "GCONV_PATH",
  "BASH_ENV",
  "ENV",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "PERL5OPT",
  "RUBYOPT",
]

const unsafeEnvironment = () =>
  unsafeEnvironmentKeys.filter((key) => (process.env[key]?.length ?? 0) > 0)

export const main = async () => {
  const unsafe = unsafeEnvironment()
  if (unsafe.length > 0) {
    throw new GateError("unsafe_environment")
  }
  const identity = currentGateIdentity({
    readLink: (path) => readlinkSync(path, "utf8"),
    readText: (path) => readFileSync(path, "utf8"),
  })
  const markerPath =
    process.env["CHAD_ISOLATION_MARKER"] ?? "/run/chad-isolation/ready.json"
  const timeoutText = process.env["CHAD_ISOLATION_TIMEOUT_MS"] ?? "30000"
  const timeoutMs = Number(timeoutText)
  await waitForGuard({
    markerPath,
    timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : 30_000,
    intervalMs: 100,
    readMarker: (path) => readFileSync(path, "utf8"),
    identity,
    now: () => Date.now(),
    sleep: (durationMs) =>
      new Promise<void>((resolve) => setTimeout(resolve, durationMs)),
  })
  const command =
    process.argv.length > 2
      ? process.argv.slice(2)
      : ["/usr/local/bin/chad", "serve"]
  const child = spawn(command[0] ?? "/usr/local/bin/chad", command.slice(1), {
    env: process.env,
    stdio: "inherit",
  })
  const onTerm = () => {
    if (!child.killed) child.kill("SIGTERM")
  }
  const onInt = () => {
    if (!child.killed) child.kill("SIGINT")
  }
  const onHup = () => {
    if (!child.killed) child.kill("SIGHUP")
  }
  process.on("SIGTERM", onTerm)
  process.on("SIGINT", onInt)
  process.on("SIGHUP", onHup)
  const code = await new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(1))
    child.once("close", (exitCode) => resolve(exitCode))
  })
  process.off("SIGTERM", onTerm)
  process.off("SIGINT", onInt)
  process.off("SIGHUP", onHup)
  if (code !== 0) process.exitCode = code ?? 1
}

const invokedDirectly =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith("executor-isolation-gate-runtime.ts") ||
    process.argv[1].endsWith("executor-isolation-gate.js") ||
    process.argv[1].endsWith("/gate.js"))

if (invokedDirectly) {
  main().catch((error: unknown) => {
    const reason =
      error instanceof GateError ? error.reason : "identity_mismatch"
    console.error(`executor isolation gate refused startup: ${reason}`)
    process.exitCode = 1
  })
}
