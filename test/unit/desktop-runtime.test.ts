import { spawn, type ChildProcess } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  watch,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Schema } from "effect"
import { expect, it, onTestFinished } from "vitest"
import {
  containerName,
  desktopRuntimePath,
  withDesktopLock,
} from "../../scripts/desktop-start.ts"
import {
  guardGatedContainer,
  IsolationGuardError,
} from "../../scripts/desktop-runtime.ts"

const id = "a".repeat(64)
const Attempt = Schema.Struct({
  index: Schema.Int,
  pid: Schema.Int,
  action: Schema.Literals(["start", "attach"]),
})
const Ending = Schema.Struct({
  code: Schema.NullOr(Schema.Int),
  signal: Schema.NullOr(Schema.String),
})

const observe = (directory: string, ready: () => boolean) =>
  new Promise<void>((resolve, reject) => {
    let ended = false
    const finish = (error?: Error) => {
      if (ended) return
      ended = true
      watcher.close()
      clearTimeout(timer)
      if (error === undefined) resolve()
      else reject(error)
    }
    const check = () => {
      try {
        if (ready()) finish()
      } catch {
        finish(new Error("The runtime fixture could not be observed."))
      }
    }
    const watcher = watch(directory, check)
    const timer = setTimeout(
      () => finish(new Error("The runtime fixture made no expected progress.")),
      12_000,
    )
    watcher.once("error", () =>
      finish(new Error("The runtime fixture watcher failed.")),
    )
    check()
  })

const fixture = (plan: ReadonlyArray<"hold" | "signal">) => {
  const directory = mkdtempSync(join(tmpdir(), "chad-supervisor-"))
  const state = join(directory, "state")
  const executable = join(directory, "docker")
  writeFileSync(join(directory, "plan.json"), JSON.stringify(plan))
  writeFileSync(
    executable,
    `#!${process.execPath}
const { existsSync, readFileSync, writeFileSync, rmSync, renameSync, watch } = require("node:fs")
const { dirname, join } = require("node:path")
const directory = dirname(process.argv[1])
const path = (name) => join(directory, name)
const args = process.argv.slice(2)
const id = ${JSON.stringify(id)}
const publish = (name, value) => {
  const temporary = path(name + "." + process.pid + ".next")
  writeFileSync(temporary, value)
  renameSync(temporary, path(name))
}
const denied = ["DOCKER_HOST", "DOCKER_CONTEXT", "CONTAINER_HOST", "CONTAINER_CONNECTION", "CONTAINERS_CONF", "PODMAN_CONNECTIONS_CONF"]
if (args[0] !== "--remote=false" || denied.some((key) => process.env[key] !== undefined)) process.exit(90)
const running = path("running")
if (args[1] === "info") {
  console.log(JSON.stringify({ version: "5.8.9", rootless: true }))
} else if (args[1] === "inspect" && args.includes("{{json .Mounts}}") && args.at(-1) === id) {
  console.log("[]")
} else if (args[1] === "inspect" && args.at(-1) === ${JSON.stringify(containerName)}) {
  console.log(JSON.stringify({
    Id: id, Name: ${JSON.stringify(containerName)},
    State: { Status: existsSync(running) ? "running" : "exited", Running: existsSync(running) },
    HostConfig: { AutoRemove: false, RestartPolicy: { Name: "no" } },
  }))
} else if (args[1] === "stop" && args[2] === "--time=10" && args[3] === id && args.length === 4) {
  const marker = JSON.parse(readFileSync(path("state/stop.json"), "utf8"))
  if (marker.id !== id || marker.boot !== readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()) process.exit(91)
  writeFileSync(path("stopped-after-marker"), "")
  if (existsSync(running)) {
    const index = Number(readFileSync(path("count"), "utf8"))
    if (!Number.isSafeInteger(index) || index <= 0) process.exit(94)
    publish("release-" + index, "17")
  }
  console.log(id)
} else if (
  args.length === 4 && args[3] === id &&
  ((args[1] === "start" && args[2] === "--attach") ||
   (args[1] === "attach" && args[2] === "--sig-proxy=true"))
) {
  const index = existsSync(path("count")) ? Number(readFileSync(path("count"), "utf8")) + 1 : 1
  const plan = JSON.parse(readFileSync(path("plan.json"), "utf8"))
  publish("count", String(index))
  const release = path("release-" + index)
  const done = () => {
    rmSync(running, { force: true })
  }
  writeFileSync(running, "")
  if (plan[index - 1] === "signal") {
    done()
    publish("attempt-" + index + ".json", JSON.stringify({ index, pid: process.pid, action: args[1] }))
    process.kill(process.pid, "SIGTERM")
  } else {
    let ended = false
    const finish = (code) => {
      if (ended) return
      ended = true
      watcher.close()
      clearTimeout(watchdog)
      done()
      process.exit(code)
    }
    const check = () => {
      if (existsSync(release)) finish(Number(readFileSync(release, "utf8")))
    }
    const watcher = watch(directory, check)
    const watchdog = setTimeout(() => finish(98), 20_000)
    process.once("SIGTERM", () => finish(17))
    publish("attempt-" + index + ".json", JSON.stringify({ index, pid: process.pid, action: args[1] }))
    check()
  }
} else {
  process.exitCode = 92
}
`,
  )
  chmodSync(executable, 0o700)
  writeFileSync(
    join(directory, "rex"),
    `#!${process.execPath}\nprocess.exit(93)\n`,
  )
  chmodSync(join(directory, "rex"), 0o700)
  const children: Array<{
    readonly child: ChildProcess
    readonly exit: Promise<typeof Ending.Type>
  }> = []
  const run = (action: "run" | "stop" = "run") => {
    const child = spawn(
      process.execPath,
      [
        desktopRuntimePath,
        action,
        "--container-id",
        id,
        "--state-directory",
        state,
      ],
      {
        cwd: directory,
        env: {
          ...process.env,
          HOME: directory,
          PATH: `${directory}:${process.env.PATH ?? ""}`,
          CONTAINER_HOST: "ssh://synthetic-forbidden-host",
          DOCKER_CONTEXT: "synthetic-forbidden-context",
        },
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 30_000,
        killSignal: "SIGKILL",
      },
    )
    let output = ""
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString()
    })
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString()
    })
    const exit = new Promise<typeof Ending.Type>((resolve) => {
      child.once("error", () => resolve({ code: null, signal: null }))
      child.once("close", (code, signal) => resolve({ code, signal }))
    })
    const started = { child, exit, output: () => output }
    children.push(started)
    return started
  }
  const attempt = async (index: number) => {
    const path = join(directory, `attempt-${index}.json`)
    await observe(directory, () => existsSync(path))
    const value: unknown = JSON.parse(readFileSync(path, "utf8"))
    return Schema.decodeUnknownSync(Attempt)(value)
  }
  const release = (index: number, code: number) => {
    const temporary = join(directory, `release-${index}.next`)
    writeFileSync(temporary, String(code))
    renameSync(temporary, join(directory, `release-${index}`))
  }
  const count = () => Number(readFileSync(join(directory, "count"), "utf8"))
  const unlocked = () =>
    Effect.runPromise(
      withDesktopLock(
        join(state, "runtime"),
        withDesktopLock(join(state, "control"), Effect.succeed("released")),
      ),
    )
  onTestFinished(async () => {
    for (const file of readdirSync(directory)) {
      const index = /^attempt-(\d+)\.json$/.exec(file)?.[1]
      if (index !== undefined) release(Number(index), 0)
    }
    for (const { child } of children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGCONT")
        child.kill("SIGTERM")
      }
    }
    await Promise.all(children.map(({ exit }) => exit))
    rmSync(directory, { recursive: true, force: true })
  })
  return { directory, state, run, attempt, release, count, unlocked }
}

it("runs the wrapper's bounded retry budget, releases failure locks, and permits a later clean attachment", async () => {
  const engine = fixture(["hold", "hold", "hold", "hold", "hold", "signal"])
  const failed = engine.run()
  for (let index = 1; index <= 4; index++) {
    expect((await engine.attempt(index)).action).toBe("start")
    engine.release(index, 17)
  }
  expect(await failed.exit).toEqual({ code: 1, signal: null })
  expect(engine.count()).toBe(4)
  expect(await engine.unlocked()).toBe("released")
  writeFileSync(join(engine.directory, "running"), "")
  const clean = engine.run()
  expect((await engine.attempt(5)).action).toBe("attach")
  engine.release(5, 0)
  expect(await clean.exit).toEqual({ code: 0, signal: null })
  expect(engine.count()).toBe(5)
  const signalled = engine.run()
  await engine.attempt(6)
  expect(await signalled.exit).toEqual({ code: 1, signal: null })
  expect(engine.count()).toBe(6)
  expect(await engine.unlocked()).toBe("released")
}, 30_000)

it("rejects a competing wrapper and handles SIGTERM by recording stop before stopping its owned child", async () => {
  const engine = fixture(["hold"])
  const running = engine.run()
  await engine.attempt(1)
  const competing = engine.run()
  expect(await competing.exit).toEqual({ code: 1, signal: null })
  expect(engine.count()).toBe(1)
  expect(running.child.kill("SIGTERM")).toBe(true)
  expect(await running.exit).toEqual({ code: 0, signal: null })
  expect(existsSync(join(engine.directory, "stopped-after-marker"))).toBe(true)
  const stopped = engine.run()
  expect(await stopped.exit).toEqual({ code: 0, signal: null })
  expect(engine.count()).toBe(1)
  expect(await engine.unlocked()).toBe("released")
}, 20_000)

it("honors an external stop after announcing backoff, without launching another engine child", async () => {
  const engine = fixture(["hold"])
  const running = engine.run()
  await engine.attempt(1)
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      running.child.stderr.off("data", pause)
      reject(new Error("The wrapper did not enter backoff."))
    }, 12_000)
    const pause = () => {
      running.child.stderr.off("data", pause)
      clearTimeout(timer)
      if (!running.child.kill("SIGSTOP")) {
        reject(new Error("The owned wrapper could not be paused."))
        return
      }
      resolve()
    }
    running.child.stderr.once("data", pause)
    engine.release(1, 17)
  })
  const stop = engine.run("stop")
  await observe(engine.state, () => existsSync(join(engine.state, "stop.json")))
  expect(running.child.kill("SIGCONT")).toBe(true)
  expect(await stop.exit).toEqual({ code: 0, signal: null })
  expect(existsSync(join(engine.directory, "stopped-after-marker"))).toBe(true)
  expect(await running.exit).toEqual({ code: 0, signal: null })
  expect(engine.count()).toBe(1)
  expect(await engine.unlocked()).toBe("released")
}, 20_000)

const guardBase = {
  containerId: id,
  markerPath: "/tmp/chad-isolation-marker.json",
  signal: new AbortController().signal,
  timeoutMs: 1_000,
  now: () => 0,
  sleep: async () => undefined,
}

it("arms a started gated candidate once and stops it without retrying a failed arm", async () => {
  const calls: Array<string> = []
  await guardGatedContainer({
    ...guardBase,
    waitForPid: () => 4242,
    arm: ({ containerId }) => {
      calls.push(`arm:${containerId}`)
    },
    inspect: () => {
      calls.push("inspect")
    },
    stop: () => {
      calls.push("stop")
    },
  })
  expect(calls).toEqual([`arm:${id}`])

  const failed: Array<string> = []
  let caught: unknown
  try {
    await guardGatedContainer({
      ...guardBase,
      waitForPid: () => 4242,
      arm: () => {
        failed.push("arm")
        throw new Error("firewall verification failed")
      },
      inspect: () => {
        failed.push("inspect")
      },
      stop: () => {
        failed.push("stop")
      },
    })
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(IsolationGuardError)
  if (caught instanceof IsolationGuardError) {
    expect(caught.reason).toBe("failed")
  }
  expect(failed).toEqual(["arm", "inspect", "stop"])
})

it("bounds waiting for a gated start, stops once on timeout, and honors abort before arming", async () => {
  const timedOut: Array<string> = []
  let timeoutError: unknown
  try {
    await guardGatedContainer({
      ...guardBase,
      timeoutMs: 0,
      waitForPid: () => undefined,
      arm: () => {
        timedOut.push("arm")
      },
      inspect: () => {
        timedOut.push("inspect")
      },
      stop: () => {
        timedOut.push("stop")
      },
    })
  } catch (error) {
    timeoutError = error
  }
  expect(timeoutError).toBeInstanceOf(IsolationGuardError)
  if (timeoutError instanceof IsolationGuardError) {
    expect(timeoutError.reason).toBe("not_started")
  }
  expect(timedOut).toEqual(["stop"])

  const abort = new AbortController()
  const aborted: Array<string> = []
  let abortError: unknown
  try {
    await guardGatedContainer({
      ...guardBase,
      signal: abort.signal,
      timeoutMs: 5_000,
      now: () => 0,
      waitForPid: () => undefined,
      sleep: async () => {
        abort.abort()
        throw new Error("aborted")
      },
      arm: () => {
        aborted.push("arm")
      },
      inspect: () => {
        aborted.push("inspect")
      },
      stop: () => {
        aborted.push("stop")
      },
    })
  } catch (error) {
    abortError = error
  }
  expect(abortError).toBeInstanceOf(IsolationGuardError)
  if (abortError instanceof IsolationGuardError) {
    expect(abortError.reason).toBe("aborted")
  }
  expect(aborted).toEqual([])
})
