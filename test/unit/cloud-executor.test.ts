import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawn } from "node:child_process"
import { once } from "node:events"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Context, Effect, Layer, Redacted } from "effect"
import { expect, onTestFinished, test } from "vitest"
import * as Config from "../../src/executor/Config.ts"
import * as Machine from "../../src/executor/Machine.ts"

test("cloud config is opt-in, rejects partial and unsafe URLs, and keeps tokens redacted", async () => {
  expect(await Effect.runPromise(Config.read({}))).toBeUndefined()
  for (const url of [
    "http://cloud.example",
    "https://token@cloud.example",
    "not a url",
  ]) {
    const result = await Effect.runPromise(
      Effect.result(
        Config.read({
          CHAD_CLOUD_URL: url,
          CHAD_CLOUD_MACHINE_ID: "desktop",
          CHAD_CLOUD_MACHINE_TOKEN: "do-not-print",
        }),
      ),
    )
    expect(result._tag).toBe("Failure")
    expect(JSON.stringify(result)).not.toContain("do-not-print")
  }
  const config = await Effect.runPromise(
    Config.read({
      CHAD_CLOUD_URL: "https://cloud.example",
      CHAD_CLOUD_MACHINE_ID: "desktop",
      CHAD_CLOUD_MACHINE_TOKEN: "do-not-print",
    }),
  )
  expect(config?.url).toBe("https://cloud.example")
  expect(Redacted.isRedacted(config?.token)).toBe(true)
  expect(JSON.stringify(config)).not.toContain("do-not-print")
  const partial = await Effect.runPromise(
    Effect.result(Config.read({ CHAD_CLOUD_MACHINE_ID: "desktop" })),
  )
  expect(partial._tag).toBe("Failure")

  const directory = mkdtempSync(join(tmpdir(), "chad-worker-config-"))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  const load = () =>
    Effect.runPromise(
      Config.load({}, directory).pipe(Effect.provide(NodeServices.layer)),
    )
  expect(await load()).toBeUndefined()
  mkdirSync(join(directory, "state"))
  const pending = join(directory, "state", "worker-pair.json")
  writeFileSync(pending, "{}")
  await expect(load()).rejects.toMatchObject({ reason: "RecoveryState" })
  const enrollment = join(directory, "state", "worker.json")
  writeFileSync(
    enrollment,
    JSON.stringify({
      url: "https://cloud.example",
      machineId: "paired-worker",
      token: "a".repeat(64),
    }),
  )
  const loaded = await load()
  expect(loaded?.machineId).toBe("paired-worker")
  expect(JSON.stringify(loaded)).not.toContain("a".repeat(64))
  writeFileSync(enrollment, "broken")
  await expect(load()).rejects.toMatchObject({ reason: "RecoveryState" })
})

test("a machine incarnation is admitted under its exclusive OS-released lock and only a recorded predecessor is proved dead", async () => {
  const directory = mkdtempSync(join(tmpdir(), "chad-executor-"))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  const open = (incarnationId: string) =>
    Machine.layer({
      directory: join(directory, "machines"),
      machineId: "../desktop",
      incarnationId,
    })
  await Effect.runPromise(
    Effect.gen(function* () {
      const scope = yield* Effect.scope
      const first = yield* Layer.buildWithScope(open("process-1"), scope)
      expect(Context.get(first, Machine.Machine)).toMatchObject({
        previousIncarnationId: null,
        predecessor: "Unknown",
      })
      const blocked = yield* Effect.result(
        Layer.buildWithScope(open("process-2"), scope),
      )
      expect(blocked).toMatchObject({
        _tag: "Failure",
        failure: { reason: "LockHeld" },
      })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
  const restarted = await Effect.runPromise(
    Effect.service(Machine.Machine).pipe(
      Effect.provide(open("process-2").pipe(Layer.provide(NodeServices.layer))),
    ),
  )
  expect(restarted).toMatchObject({
    identity: { machineId: "../desktop", incarnationId: "process-2" },
    previousIncarnationId: "process-1",
    predecessor: "LockAcquired",
  })
})

test("a killed executor releases the machine lock but preserves the predecessor identity for cloud reconciliation", async () => {
  const directory = mkdtempSync(join(tmpdir(), "chad-executor-kill-"))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  const options = { directory, machineId: "desktop" }
  const source = `
    import { Effect, Layer } from "effect"
    import * as NodeServices from "@effect/platform-node/NodeServices"
    import * as Machine from ${JSON.stringify(new URL("../../src/executor/Machine.ts", import.meta.url).href)}
    process.stdin.resume()
    Effect.runFork(Effect.gen(function* () {
      yield* Machine.Machine
      process.stdout.write("ready\\n")
      return yield* Effect.never
    }).pipe(Effect.provide(
      Machine.layer(${JSON.stringify({ ...options, incarnationId: "killed-process" })})
        .pipe(Layer.provide(NodeServices.layer))
    )))
  `
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
    stdio: ["pipe", "pipe", "pipe"],
  })
  onTestFinished(() => {
    child.kill("SIGKILL")
  })
  const ready = await Promise.race([
    once(child.stdout, "data").then(([chunk]) => String(chunk)),
    once(child, "exit").then(() => "exited"),
  ])
  expect(ready).toBe("ready\n")
  const open = Machine.layer({
    ...options,
    incarnationId: "replacement-process",
  }).pipe(Layer.provide(NodeServices.layer))
  const refused = await Effect.runPromise(
    Effect.service(Machine.Machine).pipe(Effect.provide(open), Effect.result),
  )
  expect(refused).toMatchObject({
    _tag: "Failure",
    failure: { reason: "LockHeld" },
  })
  const exited = once(child, "exit")
  child.kill("SIGKILL")
  await exited
  const restarted = await Effect.runPromise(
    Effect.service(Machine.Machine).pipe(Effect.provide(open)),
  )
  expect(restarted).toMatchObject({
    identity: { incarnationId: "replacement-process" },
    previousIncarnationId: "killed-process",
    predecessor: "LockAcquired",
  })
})
