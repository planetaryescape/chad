import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { Effect, Schema } from "effect"
import {
  DesktopStartFailure,
  DesktopDirectory,
  desktopEnvironment,
  desktopStopRequested,
  inspectDesktopContainer,
  stopDesktopContainer,
  withDesktopLock,
} from "./desktop-start.ts"
import {
  armContainerGuard,
  containerPid,
  verifyArmedGuard,
} from "../cloud/scripts/executor-isolation-host.ts"
import { startRelay } from "../cloud/scripts/executor-isolation-relay.ts"

const Options = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  state: DesktopDirectory,
})

export const desktopRetryDelay = (
  code: number | null,
  retries: number,
  stopped: boolean,
): number | undefined => {
  if (stopped || code === null || code === 0 || retries >= 3) return undefined
  return 1_000 * 2 ** retries
}

export class IsolationGuardError extends Error {
  readonly reason: "aborted" | "not_started" | "failed"
  readonly diagnostic: string

  constructor(
    reason: "aborted" | "not_started" | "failed",
    diagnostic: string,
  ) {
    super(diagnostic)
    this.name = "IsolationGuardError"
    this.reason = reason
    this.diagnostic = diagnostic
  }
}

export const guardGatedContainer = async (options: {
  readonly containerId: string
  readonly markerPath: string
  readonly signal: AbortSignal
  readonly timeoutMs?: number
  readonly now: () => number
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>
  readonly waitForPid: (containerId: string) => number | undefined
  readonly arm: (input: {
    readonly containerId: string
    readonly markerPath: string
  }) => void
  readonly inspect: (containerId: string) => void
  readonly stop: (containerId: string) => void
}) => {
  const timeoutMs = options.timeoutMs ?? 10_000
  const deadline = options.now() + timeoutMs
  let started = false
  while (options.now() < deadline) {
    if (options.signal.aborted) {
      throw new IsolationGuardError("aborted", "Startup was cancelled.")
    }
    if (options.waitForPid(options.containerId) !== undefined) {
      started = true
      break
    }
    try {
      await options.sleep(100, options.signal)
    } catch {
      throw new IsolationGuardError("aborted", "Startup was cancelled.")
    }
  }
  if (!started) {
    let stopped = true
    try {
      options.stop(options.containerId)
    } catch {
      stopped = false
    }
    if (stopped) {
      throw new IsolationGuardError(
        "not_started",
        "The gated container did not start in time; it was stopped.",
      )
    }
    throw new IsolationGuardError(
      "failed",
      "The gated container did not start in time and could not be stopped.",
    )
  }
  if (options.signal.aborted) {
    throw new IsolationGuardError("aborted", "Startup was cancelled.")
  }
  try {
    options.arm({
      containerId: options.containerId,
      markerPath: options.markerPath,
    })
  } catch {
    try {
      options.inspect(options.containerId)
    } catch {}
    let stopped = true
    try {
      options.stop(options.containerId)
    } catch {
      stopped = false
    }
    throw new IsolationGuardError(
      "failed",
      stopped
        ? "The isolation guard failed; the candidate container was stopped."
        : "The isolation guard failed and the candidate container could not be stopped.",
    )
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const inspectIsolationMount = (containerId: string) => {
  const result = spawnSync(
    "docker",
    ["--remote=false", "inspect", "--format", "{{json .Mounts}}", containerId],
    {
      env: desktopEnvironment(),
      encoding: "utf8",
      timeout: 15_000,
      killSignal: "SIGKILL",
      maxBuffer: 1_048_576,
    },
  )
  if (result.error !== undefined || result.status !== 0) {
    throw new Error("container mounts unavailable")
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(result.stdout)
  } catch {
    throw new Error("container mounts malformed")
  }
  if (!Array.isArray(parsed)) {
    throw new Error("container mounts malformed")
  }
  const matches = parsed.filter(
    (mount): mount is Record<string, unknown> =>
      isRecord(mount) && mount["Destination"] === "/run/chad-isolation",
  )
  if (matches.length === 0) return undefined
  if (matches.length !== 1) throw new Error("ambiguous isolation mount")
  const mount = matches[0]
  if (
    mount === undefined ||
    typeof mount["Source"] !== "string" ||
    mount["RW"] !== false
  ) {
    throw new Error("isolation mount must be read-only")
  }
  return mount["Source"]
}

export const runDesktopRuntime = Effect.fnUntraced(function* (
  options: typeof Options.Type,
): Effect.fn.Return<0 | 1, DesktopStartFailure> {
  return yield* withDesktopLock(
    join(options.state, "runtime"),
    Effect.gen(function* () {
      const controller = new AbortController()
      let active: ChildProcess | undefined
      let stopFailed = false
      let killTimer: ReturnType<typeof setTimeout> | undefined
      let wake: (() => void) | undefined
      let isolatedGuard: Promise<void> | undefined
      let abortGuard: (() => void) | undefined
      const stop = () => {
        controller.abort()
        wake?.()
      }
      const isolationHostDir = yield* Effect.try({
        try: () => inspectIsolationMount(options.id),
        catch: () =>
          new DesktopStartFailure({
            message: "The container isolation guard could not be inspected.",
          }),
      })
      yield* Effect.acquireRelease(
        isolationHostDir === undefined
          ? Effect.undefined
          : Effect.tryPromise({
              try: () => startRelay(),
              catch: () =>
                new DesktopStartFailure({
                  message:
                    "The isolated executor TLS relay could not bind or load its certificate.",
                }),
            }),
        (server) =>
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                if (server === undefined) {
                  resolve()
                  return
                }
                server.closeAllConnections()
                server.close(() => resolve())
              }),
          ),
      )
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          process.once("SIGTERM", stop)
          process.once("SIGINT", stop)
          process.once("SIGHUP", stop)
        }),
        () =>
          Effect.gen(function* () {
            process.off("SIGTERM", stop)
            process.off("SIGINT", stop)
            process.off("SIGHUP", stop)
            clearTimeout(killTimer)
            controller.abort()
            abortGuard?.()
            const guard = isolatedGuard
            if (guard !== undefined) {
              yield* Effect.promise(() => guard)
            }
            const child = active
            if (child !== undefined) {
              yield* stopDesktopContainer(options.id, options.state).pipe(
                Effect.catchTag("DesktopStartFailure", () =>
                  Effect.sync(() => {
                    console.error("Runtime cleanup needs owner reconciliation.")
                  }),
                ),
              )
              child.kill("SIGKILL")
            }
          }),
      )
      for (let retries = 0; ; retries++) {
        if (controller.signal.aborted) {
          yield* stopDesktopContainer(options.id, options.state)
          return 0
        }
        const launched = yield* withDesktopLock(
          join(options.state, "control"),
          Effect.gen(function* () {
            if (
              controller.signal.aborted ||
              (yield* desktopStopRequested(options.id, options.state))
            )
              return undefined
            const state = yield* inspectDesktopContainer(options.id)
            const running = state.Status === "running" && state.Running
            if (
              !running &&
              (state.Running || !["created", "exited"].includes(state.Status))
            ) {
              return yield* new DesktopStartFailure({
                message: "The container cannot safely be started.",
              })
            }
            if (yield* desktopStopRequested(options.id, options.state)) {
              return undefined
            }
            const markerPath =
              isolationHostDir === undefined
                ? undefined
                : join(isolationHostDir, "ready.json")
            if (markerPath !== undefined && running) {
              yield* Effect.try({
                try: () =>
                  verifyArmedGuard({
                    containerId: options.id,
                    markerPath,
                  }),
                catch: () =>
                  new DesktopStartFailure({
                    message:
                      "The running gated container isolation is not armed.",
                  }),
              })
            }
            return yield* Effect.try({
              try: () => {
                const child = spawn(
                  "docker",
                  [
                    "--remote=false",
                    ...(running
                      ? ["attach", "--sig-proxy=true"]
                      : ["start", "--attach"]),
                    options.id,
                  ],
                  { env: desktopEnvironment(), stdio: "inherit" },
                )
                active = child
                const done = new Promise<number | null>((resolve) => {
                  child.once("error", () => resolve(null))
                  child.once("close", (code) => resolve(code))
                })
                let guardResult:
                  | Promise<
                      | { readonly ok: true }
                      | { readonly ok: false; readonly error: unknown }
                    >
                  | undefined
                if (markerPath !== undefined && !running) {
                  const attemptAbort = new AbortController()
                  abortGuard = () => attemptAbort.abort()
                  const signal = AbortSignal.any([
                    controller.signal,
                    attemptAbort.signal,
                  ])
                  const guard = guardGatedContainer({
                    containerId: options.id,
                    markerPath,
                    signal,
                    now: () => Date.now(),
                    sleep: async (ms, sleepSignal) => {
                      await delay(ms, undefined, { signal: sleepSignal })
                    },
                    waitForPid: (id) => {
                      try {
                        return containerPid(id)
                      } catch {
                        return undefined
                      }
                    },
                    arm: armContainerGuard,
                    inspect: (id) => {
                      const result = spawnSync(
                        "docker",
                        [
                          "--remote=false",
                          "inspect",
                          "--format",
                          "{{.State.Status}}",
                          id,
                        ],
                        {
                          env: desktopEnvironment(),
                          timeout: 5_000,
                          killSignal: "SIGKILL",
                          stdio: "ignore",
                        },
                      )
                      if (result.error !== undefined || result.status !== 0) {
                        throw new Error("container state unavailable")
                      }
                    },
                    stop: (id) => {
                      const result = spawnSync(
                        "docker",
                        ["--remote=false", "stop", "--time=10", id],
                        {
                          env: desktopEnvironment(),
                          timeout: 15_000,
                          killSignal: "SIGKILL",
                          stdio: "ignore",
                        },
                      )
                      if (result.error !== undefined || result.status !== 0) {
                        throw new Error("container stop failed")
                      }
                    },
                  })
                  guardResult = guard.then(
                    (): { readonly ok: true } => ({ ok: true }),
                    (
                      error: unknown,
                    ): { readonly ok: false; readonly error: unknown } => ({
                      ok: false,
                      error,
                    }),
                  )
                  isolatedGuard = guardResult.then(() => undefined)
                }
                return { done, guardResult, abortGuard }
              },
              catch: () =>
                new DesktopStartFailure({
                  message:
                    "The visible container command could not be spawned.",
                }),
            })
          }),
        )
        if (launched === undefined) return stopFailed ? 1 : 0
        const wakePromise = new Promise<{ readonly kind: "wake" }>(
          (resolve) => {
            wake = () => resolve({ kind: "wake" })
            if (controller.signal.aborted) wake()
          },
        )
        const first = yield* Effect.promise(() =>
          Promise.race([
            launched.done.then(
              (
                code,
              ): { readonly kind: "done"; readonly code: number | null } => ({
                kind: "done",
                code,
              }),
            ),
            ...(launched.guardResult === undefined
              ? []
              : [
                  launched.guardResult.then(
                    (
                      result,
                    ): {
                      readonly kind: "guard"
                      readonly result:
                        | { readonly ok: true }
                        | { readonly ok: false; readonly error: unknown }
                    } => ({ kind: "guard", result }),
                  ),
                ]),
            wakePromise,
          ]),
        )
        let code: number | null = null
        if (first.kind === "guard" && !first.result.ok) {
          const error = first.result.error
          if (
            error instanceof IsolationGuardError &&
            error.reason === "aborted" &&
            controller.signal.aborted
          ) {
            wake = undefined
          } else {
            launched.abortGuard?.()
            yield* Effect.promise(() => launched.done)
            active = undefined
            wake = undefined
            return yield* new DesktopStartFailure({
              message:
                error instanceof IsolationGuardError
                  ? error.diagnostic
                  : "The container isolation guard failed.",
            })
          }
        } else if (first.kind === "done") {
          launched.abortGuard?.()
          const guardResult = launched.guardResult
          if (guardResult !== undefined) {
            const settled = yield* Effect.promise(() => guardResult)
            if (
              !settled.ok &&
              !(
                settled.error instanceof IsolationGuardError &&
                settled.error.reason === "aborted"
              )
            ) {
              active = undefined
              wake = undefined
              return yield* new DesktopStartFailure({
                message:
                  settled.error instanceof IsolationGuardError
                    ? settled.error.diagnostic
                    : "The container isolation guard failed.",
              })
            }
          }
          code = first.code
          wake = undefined
        } else if (first.kind === "wake") {
          launched.abortGuard?.()
          const guardResult = launched.guardResult
          if (guardResult !== undefined) {
            yield* Effect.promise(() => guardResult)
          }
          wake = undefined
        } else {
          const secondWake = new Promise<null>((resolve) => {
            wake = () => resolve(null)
            if (controller.signal.aborted) wake()
          })
          code = yield* Effect.promise(() =>
            Promise.race([launched.done, secondWake]),
          )
          wake = undefined
        }
        if (controller.signal.aborted) {
          yield* stopDesktopContainer(options.id, options.state).pipe(
            Effect.catchTag("DesktopStartFailure", () =>
              Effect.sync(() => {
                stopFailed = true
                console.error("The explicit stop needs owner reconciliation.")
              }),
            ),
          )
          if (stopFailed) active?.kill("SIGTERM")
          killTimer = setTimeout(() => active?.kill("SIGKILL"), 15_000)
          code = yield* Effect.promise(() => launched.done)
          clearTimeout(killTimer)
        }
        active = undefined
        const stopped =
          controller.signal.aborted ||
          (yield* desktopStopRequested(options.id, options.state))
        const wait = desktopRetryDelay(code, retries, stopped)
        if (wait === undefined) {
          if (stopFailed) return 1
          return stopped || code === 0 ? 0 : 1
        }
        console.error(
          `The visible container command exited unexpectedly; retry ${retries + 1}/3.`,
        )
        yield* Effect.promise(() =>
          delay(wait, undefined, { signal: controller.signal }).catch(
            () => undefined,
          ),
        )
      }
    }).pipe(Effect.scoped),
  )
})

const main = Effect.gen(function* () {
  const parsed = yield* Effect.try({
    try: () =>
      parseArgs({
        allowPositionals: true,
        options: {
          "container-id": { type: "string" },
          "state-directory": { type: "string" },
        },
      }),
    catch: () =>
      new DesktopStartFailure({ message: "Invalid runtime arguments." }),
  })
  const action = parsed.positionals[0]
  if (
    parsed.positionals.length !== 1 ||
    (action !== "run" && action !== "stop") ||
    process.platform !== "linux" ||
    process.getuid?.() === 0
  ) {
    return yield* new DesktopStartFailure({
      message: "Expected a non-root Linux run or stop command.",
    })
  }
  const options = yield* Schema.decodeUnknownEffect(Options)({
    id: parsed.values["container-id"],
    state: parsed.values["state-directory"],
  }).pipe(
    Effect.mapError(
      () => new DesktopStartFailure({ message: "Invalid runtime identity." }),
    ),
  )
  if (action === "stop") {
    yield* stopDesktopContainer(options.id, options.state)
    return 0
  }
  return yield* runDesktopRuntime(options)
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
        onSuccess: (code) => {
          process.exitCode = code
        },
      }),
    ),
  )
}
