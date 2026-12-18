import { inspect } from "node:util"
import { Cause, Duration, Effect, Exit, Layer, Sink, Stream } from "effect"
import * as PlatformError from "effect/PlatformError"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { expect, it } from "vitest"
import * as Once from "../../src/daemon/Once.ts"
import * as Spawner from "../../src/daemon/Spawner.ts"

it("preserves the released process exit status and redacts its failure", async () => {
  const value = "once-status-7c3e9a41d2"
  const once = Once.make(Duration.minutes(5))
  const request = once.open("local:t1", "s1")
  once.submit(request.id, "local:t1", value)
  const error = PlatformError.systemError({
    _tag: "Unknown",
    module: "ChildProcess",
    method: "exitStatus",
    pathOrDescriptor: value,
    cause: new Error(value),
  })
  const handle = ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    exitStatus: Effect.fail(error),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  })
  const inner = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() => Effect.succeed(handle)),
  )
  const exit = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const child = yield* spawner.spawn(ChildProcess.make("fixture"))
      return yield* child.exitStatus
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Spawner.layer("s1", undefined, undefined, () =>
          once.redactor("s1"),
        ).pipe(Layer.provide(inner)),
      ),
    ),
  )
  expect(Exit.isFailure(exit)).toBe(true)
  if (Exit.isSuccess(exit)) return
  expect(Cause.pretty(exit.cause)).toContain(Once.mask)
  expect(inspect(Cause.squash(exit.cause), { depth: 10 })).not.toContain(value)
})
