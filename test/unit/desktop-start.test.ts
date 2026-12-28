import { spawn, spawnSync } from "node:child_process"
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Schema } from "effect"
import { expect, it } from "vitest"
import {
  decideDesktopStart,
  DesktopDirectory,
  desktopRuntimePath,
  containerName,
  windowLabel,
  withDesktopLock,
  type DesktopObservation,
} from "../../scripts/desktop-start.ts"

it("rejects relative directories and every previously forbidden control character", () => {
  const decode = Schema.decodeUnknownSync(DesktopDirectory)
  expect(decode("/private/workspace")).toBe("/private/workspace")
  expect(() => decode("relative/workspace")).toThrow()
  for (const code of [
    ...Array.from({ length: 32 }, (_, index) => index),
    127,
  ]) {
    expect(() =>
      decode(`/private/${String.fromCharCode(code)}workspace`),
    ).toThrow()
  }
})

it("restores only an absent or idle pane, and reconciles an uncertain mutation without replay", () => {
  const decide = (pane: DesktopObservation["pane"], pending = false) =>
    decideDesktopStart({ pane, pending, container: "stopped" })

  expect(decide("absent")).toBe("create")
  expect(decide("idle")).toBe("resume")
  expect(decide("absent", true)).toBe("reconcile")
  expect(decide("idle", true)).toBe("reconcile")
  expect(decide("busy")).toBe("refuse")
  expect(decide("ambiguous")).toBe("refuse")
  expect(decide("migration-needed")).toBe("refuse")
  expect(decide("supervised")).toBe("already-visible")
  expect(decide("attached")).toBe("refuse")
  expect(
    decideDesktopStart({
      pane: "attached",
      pending: true,
      container: "running",
    }),
  ).toBe("already-visible")
  expect(
    decideDesktopStart({
      pane: "absent",
      pending: false,
      container: "unavailable",
    }),
  ).toBe("refuse")
})

it("opens only the fixed visible command and never repeats an uncertain creation, including across invocations", () => {
  const directory = mkdtempSync(join(tmpdir(), "chad-desktop-start-"))
  const session = "session:11111111-1111-4111-8111-111111111111"
  const originalWindow = "window:22222222-2222-4222-8222-222222222222"
  const originalBlock = "block:33333333-3333-4333-8333-333333333333"
  const createdWindow = "window:44444444-4444-4444-8444-444444444444"
  const createdBlock = "block:55555555-5555-4555-8555-555555555555"
  const id = "a".repeat(64)
  const fixture = `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
const directory = dirname(process.argv[1])
const args = process.argv.slice(2)
appendFileSync(join(directory, "calls"), JSON.stringify({ program: basename(process.argv[1]), args }) + "\\n")
if (basename(process.argv[1]) === "docker") {
  if (args[0] !== "--remote=false") process.exit(2)
  if (["DOCKER_HOST", "DOCKER_CONTEXT", "CONTAINER_HOST", "CONTAINER_CONNECTION", "CONTAINERS_CONF", "PODMAN_CONNECTIONS_CONF"].some((key) => process.env[key] !== undefined)) process.exit(2)
  if (args[1] === "info") {
    console.log(JSON.stringify({ version: existsSync(join(directory, "version")) ? readFileSync(join(directory, "version"), "utf8") : "5.8.9", rootless: !existsSync(join(directory, "rootful")) }))
  } else if (args[1] === "stop") {
    if (!existsSync(join(directory, "chad-desktop-start/stop.json")) ||
        args[2] !== "--time=10" || args[3] !== ${JSON.stringify(id)}) process.exit(3)
    writeFileSync(join(directory, "stopped-after-marker"), "")
    console.log(${JSON.stringify(id)})
  } else {
  console.log(JSON.stringify({
    Id: ${JSON.stringify(id)}, Name: ${JSON.stringify(containerName)},
    State: { Status: "exited", Running: false },
    HostConfig: { AutoRemove: false, RestartPolicy: { Name: "" } },
  }))
  }
} else if (args[0] === "session" && args[1] === "inspect") {
  console.log(JSON.stringify({
    session_id: ${JSON.stringify(session)},
    windows: existsSync(join(directory, "created")) ? [{
      window_id: ${JSON.stringify(createdWindow)},
      label: ${JSON.stringify(windowLabel)},
      layers: [{ blocks: [{
        block_id: ${JSON.stringify(createdBlock)},
        flavor: "com.superlogical.terminal.shell",
      }] }],
    }] : [],
  }))
} else if (args[0] === "window" && args[1] === "new") {
  writeFileSync(join(directory, "created"), "")
  console.log(JSON.stringify({
    window_id: ${JSON.stringify(createdWindow)},
    block_ids: [${JSON.stringify(createdBlock)}],
  }))
} else if (args.at(-1) === "process") {
  console.log(JSON.stringify({ child: null, foreground: null }))
} else {
  process.exitCode = 2
}
`
  try {
    for (const name of ["rex", "docker"]) {
      const path = join(directory, name)
      writeFileSync(path, fixture)
      chmodSync(path, 0o700)
    }
    const run = (expectedId = id) =>
      spawnSync(
        process.execPath,
        [
          join(import.meta.dirname, "../../scripts/desktop-start.ts"),
          "--session",
          session,
          "--window",
          originalWindow,
          "--block",
          originalBlock,
          "--cwd",
          directory,
          "--container-id",
          expectedId,
        ],
        {
          env: {
            ...process.env,
            PATH: `${directory}:${process.env.PATH ?? ""}`,
            XDG_STATE_HOME: directory,
            DOCKER_HOST: "unix:///synthetic-forbidden-daemon",
            DOCKER_CONTEXT: "synthetic-forbidden-context",
            CONTAINER_HOST: "ssh://synthetic-forbidden-host",
            CONTAINER_CONNECTION: "synthetic-forbidden-connection",
            CONTAINERS_CONF: "/synthetic-forbidden-config",
            PODMAN_CONNECTIONS_CONF: "/synthetic-forbidden-connections",
          },
          encoding: "utf8",
          timeout: 15_000,
        },
      )
    writeFileSync(join(directory, "rootful"), "")
    const wrongEngine = run()
    expect(wrongEngine.error).toBeUndefined()
    expect(wrongEngine.status).toBe(1)
    unlinkSync(join(directory, "rootful"))
    const wrongIdentity = run("b".repeat(64))
    expect(wrongIdentity.error).toBeUndefined()
    expect(wrongIdentity.status).toBe(1)
    writeFileSync(join(directory, "version"), "5.8.10")
    const unsupported = run()
    expect(unsupported.error).toBeUndefined()
    expect(unsupported.status).toBe(1)
    writeFileSync(join(directory, "version"), "5.8.11")
    writeFileSync(join(directory, "rootful"), "")
    const rootfulNewVersion = run()
    expect(rootfulNewVersion.error).toBeUndefined()
    expect(rootfulNewVersion.status).toBe(1)
    unlinkSync(join(directory, "rootful"))
    const first = run()
    expect(first.error).toBeUndefined()
    expect(first.status).toBe(1)
    const second = run()
    expect(second.error).toBeUndefined()
    expect(second.status).toBe(1)
    const stop = spawnSync(
      process.execPath,
      [
        desktopRuntimePath,
        "stop",
        "--container-id",
        id,
        "--state-directory",
        join(directory, "chad-desktop-start"),
      ],
      {
        env: { ...process.env, PATH: `${directory}:${process.env.PATH ?? ""}` },
        encoding: "utf8",
        timeout: 15_000,
      },
    )
    expect(stop.error).toBeUndefined()
    expect(stop.status).toBe(0)
    expect(readFileSync(join(directory, "stopped-after-marker"), "utf8")).toBe(
      "",
    )
    const explicitlyStopped = run()
    expect(explicitlyStopped.error).toBeUndefined()
    expect(explicitlyStopped.status).toBe(1)
    const Call = Schema.Struct({
      program: Schema.String,
      args: Schema.Array(Schema.String),
    })
    const calls = readFileSync(join(directory, "calls"), "utf8")
      .trim()
      .split("\n")
      .map((line) => {
        const value: unknown = JSON.parse(line)
        return Schema.decodeUnknownSync(Call)(value)
      })
    expect(calls.filter((call) => call.args[0] === "window")).toEqual([
      {
        program: "rex",
        args: [
          "window",
          "new",
          "-s",
          session,
          windowLabel,
          "-c",
          directory,
          "--focus=false",
          "--shell=none",
          "--keep-open",
          "--json",
          "--",
          process.execPath,
          desktopRuntimePath,
          "run",
          "--container-id",
          id,
          "--state-directory",
          join(directory, "chad-desktop-start"),
        ],
      },
    ])
    expect(
      calls
        .filter((call) => call.program === "docker")
        .every(
          (call) =>
            call.args[0] === "--remote=false" &&
            (call.args[1] === "info" ||
              call.args[1] === "inspect" ||
              call.args[1] === "stop"),
        ),
    ).toBe(true)
    const journal: unknown = JSON.parse(
      readFileSync(join(directory, "chad-desktop-start/journal.json"), "utf8"),
    )
    expect(
      Schema.decodeUnknownSync(Schema.Struct({ pending: Schema.Boolean }))(
        journal,
      ).pending,
    ).toBe(true)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}, 20_000)

it("observes delayed managed metadata without repeating window creation or terminal input", async () => {
  const directory = mkdtempSync(join(tmpdir(), "chad-desktop-ready-"))
  const session = "session:11111111-1111-4111-8111-111111111111"
  const window = "window:22222222-2222-4222-8222-222222222222"
  const block = "block:33333333-3333-4333-8333-333333333333"
  const id = "a".repeat(64)
  const state = join(directory, "chad-desktop-start")
  const executable = `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, writeFileSync, watch } = require("node:fs")
const { basename, dirname, join } = require("node:path")
const directory = dirname(process.argv[1])
const path = (name) => join(directory, name)
const args = process.argv.slice(2)
const program = basename(process.argv[1])
appendFileSync(path("calls"), JSON.stringify({ program, args }) + "\\n")
const count = (name) => {
  const next = existsSync(path(name)) ? Number(readFileSync(path(name), "utf8")) + 1 : 1
  writeFileSync(path(name), String(next))
  return next
}
if (program === "docker") {
  if (args[0] !== "--remote=false") process.exit(2)
  if (args[1] === "info") {
    console.log(JSON.stringify({ version: "5.8.9", rootless: true }))
  } else if (args[1] === "inspect" && args.includes("{{json .Mounts}}")) {
    console.log("[]")
  } else if (args[1] === "inspect") {
    console.log(JSON.stringify({
      Id: ${JSON.stringify(id)}, Name: ${JSON.stringify(containerName)},
      State: { Status: "running", Running: true },
      HostConfig: { AutoRemove: false, RestartPolicy: { Name: "no" } },
    }))
  } else if (args[1] === "stop") {
    writeFileSync(path("release"), "")
  } else if (args[1] === "attach" || args[1] === "start") {
    const finish = () => {
      watcher.close()
      clearTimeout(timer)
      process.exit(0)
    }
    const check = () => { if (existsSync(path("release"))) finish() }
    const watcher = watch(directory, check)
    const timer = setTimeout(finish, 20_000)
    check()
  } else process.exitCode = 3
} else if (args[0] === "session" && args[1] === "inspect") {
  const visible = existsSync(path("created")) && count("view-reads") > 1
  console.log(JSON.stringify({
    session_id: ${JSON.stringify(session)},
    windows: visible ? [{
      window_id: ${JSON.stringify(window)}, label: ${JSON.stringify(windowLabel)},
      layers: [{ blocks: [{
        block_id: ${JSON.stringify(block)}, flavor: "com.superlogical.terminal.shell",
      }] }],
    }] : [],
  }))
} else if (args[0] === "window" && args[1] === "new") {
  writeFileSync(path("created"), "")
  console.log(JSON.stringify({ window_id: ${JSON.stringify(window)}, block_ids: [${JSON.stringify(block)}] }))
} else if (args.at(-1) === "process") {
  const ready = count("process-reads") > 1
  const child = ready ? {
    pid: Number(readFileSync(path("wrapper.pid"), "utf8")),
    user_id: process.getuid(), name: "node",
    cwd: directory, script: ${JSON.stringify(desktopRuntimePath)},
  } : null
  console.log(JSON.stringify({ child, foreground: child }))
} else process.exitCode = 4
`
  for (const name of ["docker", "rex"]) {
    writeFileSync(join(directory, name), executable)
    chmodSync(join(directory, name), 0o700)
  }
  const environment = {
    ...process.env,
    HOME: directory,
    PATH: `${directory}:${process.env.PATH ?? ""}`,
    XDG_STATE_HOME: directory,
  }
  const wrapper = spawn(
    process.execPath,
    [
      desktopRuntimePath,
      "run",
      "--container-id",
      id,
      "--state-directory",
      state,
    ],
    {
      cwd: directory,
      env: environment,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 25_000,
      killSignal: "SIGKILL",
    },
  )
  wrapper.stdout.resume()
  wrapper.stderr.resume()
  const exited = new Promise<void>((resolve) => {
    wrapper.once("close", () => resolve())
    wrapper.once("error", () => resolve())
  })
  try {
    if (wrapper.pid === undefined)
      throw new Error("The owned fixture did not spawn.")
    writeFileSync(join(directory, "wrapper.pid"), String(wrapper.pid))
    const started = spawnSync(
      process.execPath,
      [
        join(import.meta.dirname, "../../scripts/desktop-start.ts"),
        "--session",
        session,
        "--window",
        window,
        "--block",
        block,
        "--cwd",
        directory,
        "--container-id",
        id,
      ],
      {
        cwd: directory,
        env: environment,
        encoding: "utf8",
        timeout: 15_000,
      },
    )
    expect(started.error).toBeUndefined()
    expect(started.status).toBe(0)
    const outcome: unknown = JSON.parse(started.stdout)
    expect(
      Schema.decodeUnknownSync(
        Schema.Struct({
          status: Schema.Literal("visible"),
        }),
      )(outcome).status,
    ).toBe("visible")
    expect(
      Number(readFileSync(join(directory, "view-reads"), "utf8")),
    ).toBeGreaterThanOrEqual(3)
    expect(
      Number(readFileSync(join(directory, "process-reads"), "utf8")),
    ).toBeGreaterThanOrEqual(2)
    const Call = Schema.Struct({
      program: Schema.String,
      args: Schema.Array(Schema.String),
    })
    const recorded = readFileSync(join(directory, "calls"), "utf8")
    const calls = recorded
      .slice(0, recorded.lastIndexOf("\n"))
      .split("\n")
      .map((line) => {
        const value: unknown = JSON.parse(line)
        return Schema.decodeUnknownSync(Call)(value)
      })
    const mutations = calls.filter(
      (call) =>
        call.program === "rex" &&
        ((call.args[0] === "window" && call.args[1] === "new") ||
          call.args.includes("write")),
    )
    expect(mutations).toHaveLength(1)
    expect(mutations[0]?.args.slice(0, 2)).toEqual(["window", "new"])
    const journal: unknown = JSON.parse(
      readFileSync(join(state, "journal.json"), "utf8"),
    )
    expect(
      Schema.decodeUnknownSync(Schema.Struct({ pending: Schema.Boolean }))(
        journal,
      ).pending,
    ).toBe(false)
  } finally {
    writeFileSync(join(directory, "release"), "")
    wrapper.kill("SIGTERM")
    await exited
    rmSync(directory, { recursive: true, force: true })
  }
}, 30_000)

it("holds a real flock across the operation and releases it after failure", () => {
  const directory = mkdtempSync(join(tmpdir(), "chad-desktop-lock-"))
  try {
    const contended = Effect.runSync(
      withDesktopLock(
        directory,
        withDesktopLock(directory, Effect.succeed("incorrectly admitted")).pipe(
          Effect.match({
            onFailure: () => "locked",
            onSuccess: (value) => value,
          }),
        ),
      ),
    )
    expect(contended).toBe("locked")
    Effect.runSync(
      withDesktopLock(directory, Effect.fail("failed")).pipe(
        Effect.match({
          onFailure: () => undefined,
          onSuccess: () => undefined,
        }),
      ),
    )
    expect(
      Effect.runSync(withDesktopLock(directory, Effect.succeed("released"))),
    ).toBe("released")
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
