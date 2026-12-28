import { expect, it } from "vitest"
import {
  assertSafeEnvironment,
  encodeEnvFile,
  EnvFileError,
  parseInspectEnv,
  unsafeEnvKeys,
} from "../scripts/executor-isolation-env.ts"

const secret = "ENV_SENTINEL_SECRET"

it("clones original env into stdin-compatible text without CRLF injection and reports unsafe preload variables", () => {
  const entries = parseInspectEnv([
    "HOME=/data/home",
    `CHAD_CLOUD_MACHINE_TOKEN=${secret}`,
    "CHAD_CLOUD_URL=https://chad.local.pxp.sh",
    "EMPTY=",
  ])
  expect(unsafeEnvKeys(entries)).toEqual([])
  const encoded = encodeEnvFile(entries, [
    { key: "CHAD_CLOUD_URL", value: "https://chad.local.pxp.sh:18443" },
    { key: "CHAD_ISOLATION_MARKER", value: "/run/chad-isolation/ready.json" },
  ])
  expect(encoded).toContain("CHAD_CLOUD_URL=https://chad.local.pxp.sh:18443\n")
  expect(encoded).not.toContain("CHAD_CLOUD_URL=https://chad.local.pxp.sh\n")
  expect(encoded).toContain(`CHAD_CLOUD_MACHINE_TOKEN=${secret}\n`)
  expect(parseInspectEnv(encoded.trim().split("\n")).length).toBe(5)
  expect(() => parseInspectEnv(["NO_EQUALS"])).toThrow(EnvFileError)
  expect(() => parseInspectEnv(["BAD KEY=value"])).toThrow(EnvFileError)
  expect(() => parseInspectEnv(["A=value\r\nINJECTED=yes"])).toThrow(
    EnvFileError,
  )
  try {
    encodeEnvFile([{ key: "A", value: "bad\nvalue" }])
    expect.fail("expected rejection")
  } catch (error) {
    expect(error).toBeInstanceOf(EnvFileError)
    expect(String(error)).not.toContain("bad")
  }
  try {
    encodeEnvFile([{ key: "A", value: "bad\r\nvalue" }])
    expect.fail("expected rejection")
  } catch (error) {
    expect(error).toBeInstanceOf(EnvFileError)
    expect(String(error)).not.toContain("bad")
  }
  const unsafe = parseInspectEnv([
    "NODE_OPTIONS=--require /data/evil.js",
    "LD_PRELOAD=/data/evil.so",
    "BUN_INSTALL=/data/home/.bun",
  ])
  expect(unsafeEnvKeys(unsafe)).toEqual(["NODE_OPTIONS", "LD_PRELOAD"])
  expect(() => assertSafeEnvironment({ entries: unsafe })).toThrow(EnvFileError)
  expect(
    assertSafeEnvironment({
      entries: unsafe,
      allowPredicateReport: true,
    }),
  ).toEqual(["NODE_OPTIONS", "LD_PRELOAD"])
  try {
    assertSafeEnvironment({ entries: unsafe })
  } catch (error) {
    expect(String(error)).not.toContain("/data/evil")
  }
})
