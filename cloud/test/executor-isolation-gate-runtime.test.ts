import { spawnSync } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"

const bundledGate = join(
  import.meta.dirname,
  "../scripts/executor-isolation-gate.js",
)

const runGate = (gatePath: string, markerPath: string) =>
  spawnSync(
    process.execPath,
    [gatePath, process.execPath, "-e", "process.stdout.write('CHILD_STARTED')"],
    {
      env: {
        PATH: "/usr/bin:/bin",
        CHAD_ISOLATION_MARKER: markerPath,
        CHAD_ISOLATION_TIMEOUT_MS: "50",
      },
      encoding: "utf8",
      timeout: 5_000,
      killSignal: "SIGKILL",
    },
  )

it("runs the bundled gate artifact from a mounted gate.js basename and fails closed without a marker", () => {
  const directory = mkdtempSync(join(tmpdir(), "chad-gate-entrypoint-"))
  try {
    const gatePath = join(directory, "gate.js")
    copyFileSync(bundledGate, gatePath)
    const markerPath = join(directory, "missing-ready.json")
    expect(existsSync(markerPath)).toBe(false)
    const result = runGate(gatePath, markerPath)
    expect(result.error).toBeUndefined()
    expect(result.signal).toBeNull()
    expect(result.status).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain("executor isolation gate refused startup")
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

it("proves the prior artifact missing the mounted gate.js suffix exits 0 instead of failing closed", () => {
  const directory = mkdtempSync(join(tmpdir(), "chad-gate-prior-"))
  try {
    const current = readFileSync(bundledGate, "utf8")
    const prior = current.replace(
      /\s*\|\|\s*process\.argv\[1\]\.endsWith\("\/gate\.js"\)/,
      "",
    )
    expect(prior).not.toBe(current)
    const gatePath = join(directory, "gate.js")
    writeFileSync(gatePath, prior)
    const markerPath = join(directory, "missing-ready.json")
    expect(existsSync(markerPath)).toBe(false)
    const result = runGate(gatePath, markerPath)
    expect(result.error).toBeUndefined()
    expect(result.signal).toBeNull()
    expect(result.status).toBe(0)
    expect(result.stdout).toBe("")
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
