import { Clock, Cron, DateTime, Effect, Result } from "effect"
import { fingerprint } from "./CommandIdentity.ts"
import { Cancel, type Run, Save } from "./TimerProtocol.ts"
import { RemoteTimerError, make as makeRemote } from "./RemoteTimers.ts"
import { Queue } from "./TimerProtocol.ts"
import { Page } from "./DirectoryProtocol.ts"
import { timerId, parseTimerId } from "../../../src/TimerIdentity.ts"

interface RunOptions<Thread> {
  readonly thread: Thread
  readonly prompt: string
  readonly label: string
  readonly mention?: string | undefined
}
type ScheduleOptions<Thread> = RunOptions<Thread> & {
  readonly name: string
} & (
    | { readonly at: DateTime.Utc }
    | { readonly cron: string; readonly timezone: string }
  )
interface Scheduled<Thread> extends RunOptions<Thread> {
  readonly name: string
  readonly schedule:
    | { readonly at: DateTime.Utc }
    | { readonly cron: string; readonly timezone: string }
  readonly nextRun: DateTime.Utc
}

export const make = <Thread>(config: {
  readonly client: Effect.Success<ReturnType<typeof makeRemote>>
  readonly machineId: string
  readonly plugin: string
  readonly operationId: Effect.Effect<string>
  readonly encodeThread: (thread: Thread) => string
  readonly decodeThread: (
    encoded: string,
  ) => Effect.Effect<Thread, RemoteTimerError>
}) => {
  const id = (name: string) => timerId(config.machineId, config.plugin, name)
  const run = (key: string, input: RunOptions<Thread>): Run => ({
    key,
    plugin: config.plugin,
    machineId: config.machineId,
    thread: config.encodeThread(input.thread),
    prompt: input.prompt,
    label: input.label,
    mention: input.mention ?? null,
  })
  const inspect = (timerId: string) =>
    config.client
      .inspect(timerId)
      .pipe(
        Effect.catchTag("RemoteTimerError", (error) =>
          error.reason === "NotFound"
            ? Effect.succeed(null)
            : Effect.fail(error),
        ),
      )
  return {
    schedule: Effect.fn("RemoteTurnTimers.schedule")(function* (
      input: ScheduleOptions<Thread>,
    ) {
      const timerId = id(input.name)
      let at: number
      let recurrence: {
        readonly cron: string
        readonly timezone: string
      } | null
      if ("at" in input) {
        at = DateTime.toEpochMillis(input.at)
        recurrence = null
      } else {
        const parsed = Cron.parse(input.cron, input.timezone)
        if (Result.isFailure(parsed)) {
          return yield* new RemoteTimerError({ reason: "InvalidInput" })
        }
        const now = yield* Clock.currentTimeMillis
        at = yield* Effect.try({
          try: () => Cron.next(parsed.success, now).getTime(),
          catch: () => new RemoteTimerError({ reason: "InvalidInput" }),
        })
        recurrence = { cron: input.cron, timezone: input.timezone }
      }
      const previous = yield* inspect(timerId)
      const operationId = yield* config.operationId
      yield* config.client.save(
        timerId,
        new Save({
          operationId,
          expectedRevision: previous?.revision ?? 0,
          definition: {
            run: run(`timer/${fingerprint(timerId)}`, input),
            at,
            recurrence,
          },
        }),
      )
    }, Effect.orDie),
    cancel: Effect.fn("RemoteTurnTimers.cancel")(function* (name: string) {
      const timerId = id(name)
      const previous = yield* inspect(timerId)
      if (previous === null || previous.desired === null) return
      const operationId = yield* config.operationId
      yield* config.client.cancel(
        timerId,
        new Cancel({
          operationId,
          expectedRevision: previous.revision,
        }),
      )
    }, Effect.orDie),
    queueForTimer: Effect.fn("RemoteTurnTimers.queue")(function* (
      name: string,
      input: RunOptions<Thread>,
    ) {
      const operationId = yield* config.operationId
      const key = `timer-queued/${fingerprint([config.plugin, name, operationId])}`
      yield* config.client.queue(id(name), new Queue({ run: run(key, input) }))
    }, Effect.orDie),
    scheduled: Effect.fn("RemoteTurnTimers.scheduled")(function* () {
      const timers: Array<Scheduled<Thread>> = []
      let after: string | null = null
      while (true) {
        const page: typeof Page.Type = yield* config.client.list({
          after,
          limit: 16,
        })
        for (const { timerId, state } of page.timers) {
          const desired = state.desired
          const identity = parseTimerId(timerId)
          if (
            desired === null ||
            state.ownerMachineId !== config.machineId ||
            desired.run.plugin !== config.plugin ||
            identity === null ||
            identity.machineId !== config.machineId ||
            identity.plugin !== config.plugin
          )
            continue
          const thread = yield* config.decodeThread(desired.run.thread)
          timers.push({
            name: identity.name,
            schedule:
              desired.recurrence === null
                ? { at: DateTime.makeUnsafe(desired.at) }
                : desired.recurrence,
            thread,
            prompt: desired.run.prompt,
            label: desired.run.label,
            ...(desired.run.mention === null
              ? {}
              : { mention: desired.run.mention }),
            nextRun: DateTime.makeUnsafe(desired.at),
          })
        }
        if (page.next === null) return timers
        if (page.next === after) {
          return yield* new RemoteTimerError({ reason: "InvalidResponse" })
        }
        after = page.next
      }
    }, Effect.orDie),
  }
}
