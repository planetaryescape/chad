import { spawnSync } from "node:child_process"
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { Effect, Schema } from "effect"

export const containerName = "chad-desktop-20261129"
export const windowLabel = "Chad · desktop runtime"

const sessionId = Schema.String.check(
  Schema.isPattern(/^session:[0-9a-f-]{36}$/),
)
const windowId = Schema.String.check(Schema.isPattern(/^window:[0-9a-f-]{36}$/))
const blockId = Schema.String.check(Schema.isPattern(/^block:[0-9a-f-]{36}$/))
const containerId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))
export const DesktopDirectory = Schema.String.check(
  Schema.makeFilter((value: string) => {
    if (!value.startsWith("/")) return false
    for (let index = 0; index < value.length; index++) {
      const code = value.charCodeAt(index)
      if (code < 32 || code === 127) return false
    }
    return true
  }),
)

export const DesktopOptions = Schema.Struct({
  session: sessionId,
  window: windowId,
  block: blockId,
  cwd: DesktopDirectory,
  containerId,
})
export type DesktopOptions = typeof DesktopOptions.Type

const Target = Schema.Struct({ window: windowId, block: blockId })
const Journal = Schema.Struct({
  options: DesktopOptions,
  target: Target,
  pending: Schema.Boolean,
})
const Process = Schema.Struct({
  pid: Schema.Int,
  user_id: Schema.Int,
  name: Schema.String,
  cwd: Schema.optional(Schema.String),
  script: Schema.optional(Schema.String),
})
const Processes = Schema.Struct({
  child: Schema.optional(Schema.NullOr(Process)),
  foreground: Schema.optional(Schema.NullOr(Process)),
})
const View = Schema.Struct({
  session_id: sessionId,
  windows: Schema.Array(
    Schema.Struct({
      window_id: windowId,
      label: Schema.optional(Schema.String),
      layers: Schema.Array(
        Schema.Struct({
          blocks: Schema.Array(
            Schema.Struct({
              block_id: blockId,
              flavor: Schema.String,
            }),
          ),
        }),
      ),
    }),
  ),
})
const Created = Schema.Struct({
  window_id: windowId,
  block_ids: Schema.Array(blockId),
})
const Engine = Schema.Struct({
  version: Schema.Literals(["5.8.9", "5.8.11"]),
  rootless: Schema.Literal(true),
})
const engineFormat =
  '{"version":{{json .Version.Version}},"rootless":{{json .Host.Security.Rootless}}}'
const containerFormat =
  '{"Id":{{json .ID}},"Name":{{json .Name}},"State":{"Status":{{json .State.Status}},"Running":{{json .State.Running}}},"HostConfig":{"AutoRemove":{{json .HostConfig.AutoRemove}},"RestartPolicy":{"Name":{{json .HostConfig.RestartPolicy.Name}}}}}'
const Container = Schema.Struct({
  Id: containerId,
  Name: Schema.Literal(containerName),
  State: Schema.Struct({ Status: Schema.String, Running: Schema.Boolean }),
  HostConfig: Schema.Struct({
    AutoRemove: Schema.Literal(false),
    RestartPolicy: Schema.Struct({ Name: Schema.Literals(["no", ""]) }),
  }),
})

export class DesktopStartFailure extends Schema.TaggedError<DesktopStartFailure>()(
  "DesktopStartFailure",
  { message: Schema.String },
) {}

export type DesktopObservation = {
  readonly pane:
    | "absent"
    | "idle"
    | "attached"
    | "supervised"
    | "busy"
    | "ambiguous"
    | "migration-needed"
  readonly container: "running" | "stopped" | "unavailable"
  readonly pending: boolean
}

export const decideDesktopStart = (observation: DesktopObservation) => {
  if (
    observation.container === "unavailable" ||
    observation.pane === "busy" ||
    observation.pane === "ambiguous" ||
    observation.pane === "migration-needed"
  ) {
    return "refuse"
  }
  if (observation.pane === "supervised") return "already-visible"
  if (observation.pane === "attached") {
    return observation.container === "running" ? "already-visible" : "refuse"
  }
  if (observation.pending) return "reconcile"
  if (observation.pane === "absent") return "create"
  return "resume"
}

const io = <A>(message: string, action: () => A) =>
  Effect.try({
    try: action,
    catch: () => new DesktopStartFailure({ message }),
  })

const decode = <A, I>(schema: Schema.Codec<A, I>, text: string) =>
  io(
    "External metadata could not be decoded; no action was authorized.",
    () => {
      const value: unknown = JSON.parse(text)
      return Schema.decodeUnknownSync(schema)(value)
    },
  )

export const desktopEnvironment = () => ({
  PATH: process.env.PATH ?? "",
  HOME: process.env.HOME ?? "",
  XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? "",
  REX_AUTOSTART: "0",
})

const command = (
  program: "rex" | "docker",
  args: ReadonlyArray<string>,
  deadline?: number,
) =>
  io("A bounded metadata command failed; its output is not printed.", () => {
    const timeout =
      deadline === undefined
        ? 15_000
        : Math.min(15_000, Math.floor(deadline - performance.now()))
    if (timeout <= 0) throw new Error("observation deadline elapsed")
    const result = spawnSync(program, args, {
      env: desktopEnvironment(),
      encoding: "utf8",
      timeout,
      killSignal: "SIGKILL",
      maxBuffer: 1_048_576,
    })
    if (result.error !== undefined || result.status !== 0) {
      throw new Error("command failed")
    }
    return result.stdout
  })

const dockerPrefix = ["--remote=false"]
export const desktopRuntimePath = join(
  import.meta.dirname,
  "desktop-runtime.ts",
)
const runtimeCommand = (id: string, stateDirectory: string) => [
  process.execPath,
  desktopRuntimePath,
  "run",
  "--container-id",
  id,
  "--state-directory",
  stateDirectory,
]

export const inspectDesktopContainer = Effect.fnUntraced(function* (
  id: string,
) {
  yield* decode(
    Engine,
    yield* command("docker", [
      ...dockerPrefix,
      "info",
      "--format",
      engineFormat,
    ]),
  )
  const container = yield* decode(
    Container,
    yield* command("docker", [
      ...dockerPrefix,
      "inspect",
      "--format",
      containerFormat,
      containerName,
    ]),
  )
  if (container.Id !== id) {
    return yield* new DesktopStartFailure({
      message: "The named container identity changed.",
    })
  }
  return container.State
})

const Stop = Schema.Struct({ id: containerId, boot: Schema.String })
const boot = () =>
  readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()

export const desktopStopRequested = Effect.fnUntraced(function* (
  id: string,
  stateDirectory: string,
) {
  const path = join(stateDirectory, "stop.json")
  if (
    !(yield* io("The stop marker could not be checked.", () =>
      existsSync(path),
    ))
  )
    return false
  const marker = yield* decode(
    Stop,
    yield* io("The stop marker could not be read.", () =>
      readFileSync(path, "utf8"),
    ),
  )
  if (marker.id !== id) {
    return yield* new DesktopStartFailure({
      message: "The stop marker belongs to another container.",
    })
  }
  return (
    marker.boot === (yield* io("The boot identity could not be read.", boot))
  )
})

export const stopDesktopContainer = Effect.fnUntraced(function* (
  id: string,
  stateDirectory: string,
) {
  yield* inspectDesktopContainer(id)
  yield* io("The stop marker could not be saved.", () => {
    mkdirSync(stateDirectory, { recursive: true, mode: 0o700 })
    const path = join(stateDirectory, `stop.${process.pid}.next`)
    const fd = openSync(
      path,
      constants.O_CREAT |
        constants.O_TRUNC |
        constants.O_WRONLY |
        constants.O_NOFOLLOW,
      0o600,
    )
    try {
      writeFileSync(fd, JSON.stringify({ id, boot: boot() }))
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(path, join(stateDirectory, "stop.json"))
    const directory = openSync(stateDirectory, constants.O_RDONLY)
    try {
      fsyncSync(directory)
    } finally {
      closeSync(directory)
    }
  })
  return yield* withDesktopLock(
    join(stateDirectory, "control"),
    command("docker", [...dockerPrefix, "stop", "--time=10", id]),
    { wait: true },
  )
})

export const withDesktopLock = <A, E>(
  stateDirectory: string,
  use: Effect.Effect<A, E>,
  options: { readonly wait?: true } = {},
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const descriptor = yield* Effect.acquireRelease(
        io("The desktop launcher lock could not be opened.", () => {
          mkdirSync(stateDirectory, { recursive: true, mode: 0o700 })
          return openSync(
            join(stateDirectory, "lock"),
            constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,
            0o600,
          )
        }),
        (fd) => Effect.sync(() => closeSync(fd)),
      )
      yield* io(
        "Another desktop launcher holds the lock, or flock failed.",
        () => {
          // The inherited descriptor shares the parent's open file description, retaining the lock until close.
          const locked = spawnSync(
            "flock",
            options.wait
              ? ["--exclusive", "--timeout", "35", "3"]
              : ["--exclusive", "--nonblock", "3"],
            {
              stdio: ["ignore", "ignore", "ignore", descriptor],
              timeout: options.wait ? 40_000 : 5_000,
              killSignal: "SIGKILL",
            },
          )
          if (locked.error !== undefined || locked.status !== 0) {
            throw new Error("lock unavailable")
          }
        },
      )
      return yield* use
    }),
  )

const saveJournal = (stateDirectory: string, journal: typeof Journal.Type) =>
  io("The desktop launcher journal could not be saved.", () => {
    const temporary = join(stateDirectory, "journal.next")
    const fd = openSync(
      temporary,
      constants.O_CREAT |
        constants.O_TRUNC |
        constants.O_WRONLY |
        constants.O_NOFOLLOW,
      0o600,
    )
    try {
      writeFileSync(fd, JSON.stringify(journal))
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(temporary, join(stateDirectory, "journal.json"))
    const dir = openSync(stateDirectory, constants.O_RDONLY)
    try {
      fsyncSync(dir)
    } finally {
      closeSync(dir)
    }
  })

const inspect = Effect.fnUntraced(function* (
  options: DesktopOptions,
  target: typeof Target.Type,
  stateDirectory: string,
  deadline?: number,
): Effect.fn.Return<DesktopObservation["pane"], DesktopStartFailure> {
  const view = yield* decode(
    View,
    yield* command(
      "rex",
      ["session", "inspect", options.session, "--json"],
      deadline,
    ),
  )
  if (view.session_id !== options.session) {
    return yield* new DesktopStartFailure({
      message: "Rex returned a different session.",
    })
  }
  const named = view.windows.filter((window) => window.label === windowLabel)
  const window = view.windows.find(
    (window) => window.window_id === target.window,
  )
  if (window === undefined) {
    return named.length === 0 ? "absent" : "ambiguous"
  }
  const blocks = window.layers.flatMap((layer) => layer.blocks)
  if (
    named.length !== 1 ||
    named[0]?.window_id !== target.window ||
    blocks.length !== 1 ||
    blocks[0]?.block_id !== target.block ||
    blocks[0]?.flavor !== "com.superlogical.terminal.shell"
  ) {
    return "ambiguous"
  }
  const state = yield* decode(
    Processes,
    yield* command(
      "rex",
      ["block", "call", "-s", options.session, "-b", target.block, "process"],
      deadline,
    ),
  )
  const foreground = state.foreground
  const child = state.child
  if (
    child == null ||
    foreground == null ||
    foreground.user_id !== process.getuid?.() ||
    child.user_id !== foreground.user_id ||
    child.cwd !== options.cwd ||
    foreground.cwd !== options.cwd
  ) {
    return "busy"
  }
  if (child.script === desktopRuntimePath) {
    const argv = yield* io("The managed wrapper could not be verified.", () =>
      readFileSync(`/proc/${child.pid}/cmdline`, "utf8")
        .split("\0")
        .slice(0, -1),
    )
    const expected = runtimeCommand(options.containerId, stateDirectory)
    const exact =
      argv.length === expected.length &&
      argv.every((word, index) => word === expected[index])
    return exact ? "supervised" : "busy"
  }
  if ([".podman-wrapped", "podman"].includes(foreground.name))
    return "migration-needed"
  if (
    child.pid === foreground.pid &&
    child.cwd === options.cwd &&
    ["bash", "zsh", "fish", "sh", "dash"].includes(child.name)
  ) {
    const children = yield* io(
      "The shell's other jobs could not be checked.",
      () =>
        readFileSync(
          `/proc/${child.pid}/task/${child.pid}/children`,
          "utf8",
        ).trim(),
    )
    if (children !== "") return "busy"
    return "idle"
  }
  return "busy"
})

const waitForDesktopRuntime = Effect.fnUntraced(function* (
  options: DesktopOptions,
  target: typeof Target.Type,
  stateDirectory: string,
) {
  const deadline = performance.now() + 5_000
  while (performance.now() < deadline) {
    if (yield* desktopStopRequested(options.containerId, stateDirectory)) {
      return yield* new DesktopStartFailure({
        message: "An explicit stop interrupted readiness observation.",
      })
    }
    const pane = yield* inspect(options, target, stateDirectory, deadline)
    if (performance.now() >= deadline) break
    if (pane === "supervised") {
      if (yield* desktopStopRequested(options.containerId, stateDirectory)) {
        return yield* new DesktopStartFailure({
          message: "An explicit stop interrupted readiness observation.",
        })
      }
      return
    }
    if (pane !== "busy" && pane !== "absent" && pane !== "idle") break
    const remaining = deadline - performance.now()
    if (remaining <= 0) break
    yield* Effect.sleep(Math.min(100, remaining))
  }
  return yield* new DesktopStartFailure({
    message:
      "The visible command was not verified within five seconds; reconcile before another start.",
  })
})

export const startDesktop = Effect.fnUntraced(function* (
  options: DesktopOptions,
  stateDirectory: string,
) {
  return yield* withDesktopLock(
    stateDirectory,
    Effect.gen(function* () {
      const path = join(stateDirectory, "journal.json")
      let journal: typeof Journal.Type = {
        options,
        target: { window: options.window, block: options.block },
        pending: false,
      }
      if (
        yield* io("The journal could not be checked.", () => existsSync(path))
      ) {
        journal = yield* decode(
          Journal,
          yield* io("The journal could not be read.", () =>
            readFileSync(path, "utf8"),
          ),
        )
        if (JSON.stringify(journal.options) !== JSON.stringify(options)) {
          return yield* new DesktopStartFailure({
            message:
              "Launcher identity changed; review the saved journal before proceeding.",
          })
        }
      }
      if (yield* desktopStopRequested(options.containerId, stateDirectory)) {
        return yield* new DesktopStartFailure({
          message:
            "An explicit stop is recorded for this boot; startup was not replayed.",
        })
      }
      const container = yield* inspectDesktopContainer(options.containerId)
      const running = container.Status === "running" && container.Running
      const stopped =
        ["created", "exited"].includes(container.Status) && !container.Running
      let containerState: DesktopObservation["container"] = "unavailable"
      if (running) containerState = "running"
      if (stopped) containerState = "stopped"
      const pane = yield* inspect(options, journal.target, stateDirectory)
      if (pane === "migration-needed") {
        return yield* new DesktopStartFailure({
          message:
            "The existing Podman run pane needs an explicitly reviewed migration. It was not adopted, stopped, or restarted.",
        })
      }
      const decision = decideDesktopStart({
        pane,
        container: containerState,
        pending: journal.pending,
      })
      if (decision === "already-visible") {
        yield* saveJournal(stateDirectory, { ...journal, pending: false })
        return { status: "already-visible", ...journal.target }
      }
      if (decision === "refuse" || decision === "reconcile") {
        return yield* new DesktopStartFailure({
          message:
            "Desktop startup refused. Inspect the exact Rex pane, container, and journal; no mutation was replayed.",
        })
      }
      journal = { ...journal, pending: true }
      yield* saveJournal(stateDirectory, journal)
      let observing = false
      const mutation = Effect.gen(function* () {
        if (decision === "create") {
          const created = yield* decode(
            Created,
            yield* command("rex", [
              "window",
              "new",
              "-s",
              options.session,
              windowLabel,
              "-c",
              options.cwd,
              "--focus=false",
              "--shell=none",
              "--keep-open",
              "--json",
              "--",
              ...runtimeCommand(options.containerId, stateDirectory),
            ]),
          )
          const block = created.block_ids[0]
          if (created.block_ids.length !== 1 || block === undefined) {
            return yield* new DesktopStartFailure({
              message: "Rex returned ambiguous creation metadata.",
            })
          }
          journal = {
            ...journal,
            target: { window: created.window_id, block },
          }
          yield* saveJournal(stateDirectory, journal)
        } else {
          const data = `exec ${runtimeCommand(
            options.containerId,
            stateDirectory,
          )
            .map((word) => "'" + word.replaceAll("'", "'\\''") + "'")
            .join(" ")}\n`
          yield* command("rex", [
            "block",
            "call",
            "-s",
            options.session,
            "-b",
            journal.target.block,
            "write",
            JSON.stringify({ data }),
          ])
        }
        observing = true
        yield* waitForDesktopRuntime(options, journal.target, stateDirectory)
        yield* saveJournal(stateDirectory, { ...journal, pending: false })
        return { status: "visible", ...journal.target }
      })
      return yield* mutation.pipe(
        Effect.catchTag("DesktopStartFailure", () => {
          const failure = Effect.fail(
            new DesktopStartFailure({
              message:
                "Startup outcome is uncertain. The journal remains pending; inspect the exact pane before another start.",
            }),
          )
          if (observing) return failure
          return inspect(options, journal.target, stateDirectory).pipe(
            Effect.catchTag("DesktopStartFailure", () =>
              Effect.succeed("unreadable"),
            ),
            Effect.andThen(failure),
          )
        }),
      )
    }),
  )
})

const main = Effect.gen(function* () {
  if (process.platform !== "linux" || process.getuid?.() === 0) {
    return yield* new DesktopStartFailure({
      message: "This launcher requires a non-root Linux user.",
    })
  }
  const values = yield* io(
    "Expected explicit session, window, block, cwd and container-id arguments.",
    () =>
      parseArgs({
        options: {
          session: { type: "string" },
          window: { type: "string" },
          block: { type: "string" },
          cwd: { type: "string" },
          "container-id": { type: "string" },
        },
      }).values,
  )
  const options = yield* Schema.decodeUnknownEffect(DesktopOptions)({
    session: values.session,
    window: values.window,
    block: values.block,
    cwd: values.cwd,
    containerId: values["container-id"],
  }).pipe(
    Effect.mapError(
      () => new DesktopStartFailure({ message: "Invalid launcher arguments." }),
    ),
  )
  const home = process.env.HOME
  if (home === undefined || !isAbsolute(home)) {
    return yield* new DesktopStartFailure({
      message: "An absolute HOME is required.",
    })
  }
  const state = process.env.XDG_STATE_HOME ?? join(home, ".local/state")
  if (!isAbsolute(state)) {
    return yield* new DesktopStartFailure({
      message: "An absolute state directory is required.",
    })
  }
  return yield* startDesktop(options, join(state, "chad-desktop-start"))
})

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await Effect.runPromise(
    main.pipe(
      Effect.match({
        onFailure: (failure) => {
          console.error(failure.message)
          process.exitCode = 1
        },
        onSuccess: (outcome) => console.log(JSON.stringify(outcome)),
      }),
    ),
  )
}
