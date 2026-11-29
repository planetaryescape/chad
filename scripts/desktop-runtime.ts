import { spawn, type ChildProcess } from "node:child_process"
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
      const stop = () => {
        controller.abort()
        wake?.()
      }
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
                return { done }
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
        let code = yield* Effect.promise(() =>
          Promise.race([
            launched.done,
            new Promise<null>((resolve) => {
              wake = () => resolve(null)
              if (controller.signal.aborted) wake()
            }),
          ]),
        )
        wake = undefined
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
