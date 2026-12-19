import { randomUUID, createHash } from "node:crypto"
import { Clock, Cron, DateTime, Effect, Option, Result, Schema } from "effect"
import { ChatThread } from "effect/chat"
import { HttpClient, HttpClientRequest } from "effect/http"
import { CurrentSession } from "../Session.ts"
import { timerId as scopedTimerId, parseTimerId } from "../TimerIdentity.ts"
import type { Turns } from "../Turns.ts"
import type { Config } from "./Config.ts"
import type { Binding } from "./ActiveExecution.ts"
import { CloudError } from "./Protocol.ts"
import * as RemoteHttp from "./RemoteHttp.ts"

const Run = Schema.Struct({
  key: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
  machineId: Schema.NonEmptyString,
  plugin: Schema.NonEmptyString,
  thread: Schema.NonEmptyString,
  prompt: Schema.String,
  label: Schema.String,
  mention: Schema.NullOr(Schema.String),
})
const Definition = Schema.Struct({
  run: Run,
  at: Schema.Number,
  recurrence: Schema.NullOr(
    Schema.Struct({ cron: Schema.String, timezone: Schema.String }),
  ),
})
const Occurrence = Schema.Struct({
  revision: Schema.Int,
  scheduledAt: Schema.Number,
})
const Admitted = Schema.Struct({
  run: Run,
  occurrence: Schema.NullOr(Occurrence),
})
export const State = Schema.Struct({
  formatVersion: Schema.Literal(2),
  ownerMachineId: Schema.NullOr(Schema.String),
  revision: Schema.Int,
  generation: Schema.Int,
  desired: Schema.NullOr(Definition),
  active: Schema.NullOr(Admitted),
  queued: Schema.Array(Admitted),
  wakeAt: Schema.NullOr(Schema.Number),
})
const Page = Schema.Struct({
  timers: Schema.Array(Schema.Struct({ timerId: Schema.String, state: State })),
  next: Schema.NullOr(Schema.String),
})
const fingerprint = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex")

export const make = Effect.fn("CloudExecutor.Timers.make")(function* (
  config: Config,
  current: Effect.Effect<Binding, CloudError>,
  plugin: string,
  threads: {
    readonly encode: (
      thread: ChatThread.ChatThread,
      resolved?: {
        readonly canonical: string
        readonly source: {
          readonly connection: string
          readonly platform: string
          readonly threadId: string
          readonly actorId: string
        }
      },
    ) => Effect.Effect<string, CloudError>
    readonly decode: (
      thread: string,
    ) => Effect.Effect<ChatThread.ChatThread, CloudError>
    readonly background?: {
      readonly workspaceId: string
      readonly connectionId: string
      readonly actorId: string
    }
  },
) {
  const http = yield* HttpClient.HttpClient
  const background = yield* RemoteHttp.make(config).pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.mapRequest(
        http,
        HttpClientRequest.setHeader(
          "x-chad-timer-scope",
          JSON.stringify({
            workspaceId: threads.background?.workspaceId,
            connectionId: threads.background?.connectionId,
            actorId: threads.background?.actorId,
            plugin,
          }).replace(
            /[\u0080-\uffff]/g,
            (character) =>
              `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
          ),
        ),
      ),
    ),
  )
  const request = Effect.fnUntraced(function* <A>(
    path: string,
    body: unknown,
    schema: Schema.Codec<A>,
  ) {
    const session = yield* Effect.serviceOption(CurrentSession)
    const binding = yield* current.pipe(
      Effect.asSome,
      Effect.catchTag("CloudExecutorError", (error) =>
        error.reason === "CapabilityUnavailable" &&
        Option.isNone(session) &&
        threads.background !== undefined
          ? Effect.succeed(Option.none<Binding>())
          : Effect.fail(error),
      ),
    )
    if (Option.isSome(binding)) {
      yield* binding.value.authority.beforeAction
      const interactive = yield* RemoteHttp.make(
        config,
        Effect.succeed(binding.value.execution),
      ).pipe(Effect.provideService(HttpClient.HttpClient, http))
      return yield* interactive(path, body, schema)
    }
    return yield* background(path, body, schema)
  })
  const timerId = (name: string) =>
    scopedTimerId(config.machineId, plugin, name)
  const run = Effect.fnUntraced(function* (
    key: string,
    input: Parameters<Turns["Service"]["queue"]>[0],
    name: string,
  ) {
    let grantedThread: string | undefined
    let resolvedTarget: Parameters<typeof threads.encode>[1]
    if (plugin === "cron") {
      const scope = threads.background
      if (scope === undefined)
        return yield* new CloudError({
          operation: "timers/resolve",
          reason: "CapabilityUnavailable",
        })
      const resolved = yield* request(
        "/api/timers/resolve",
        {
          scope: {
            workspaceId: scope.workspaceId,
            connectionId: scope.connectionId,
            actorId: scope.actorId,
            plugin,
          },
          name,
          sourceThread: ChatThread.toString(input.thread),
        },
        Schema.Struct({
          threadId: Schema.NonEmptyString,
          machineId: Schema.NonEmptyString,
          ended: Schema.Boolean,
          target: Schema.Struct({
            workspaceId: Schema.NonEmptyString,
            connectionId: Schema.NonEmptyString,
            threadId: Schema.NonEmptyString,
            actorId: Schema.NonEmptyString,
          }),
        }),
      )
      if (resolved.machineId !== config.machineId || resolved.ended)
        return yield* new CloudError({
          operation: "timers/resolve",
          reason: "WrongExecution",
        })
      grantedThread = resolved.threadId
      resolvedTarget = {
        canonical: resolved.threadId,
        source: {
          connection: resolved.target.connectionId,
          platform: "discord",
          threadId: resolved.target.threadId,
          actorId: resolved.target.actorId,
        },
      }
    }
    const thread = yield* threads.encode(input.thread, resolvedTarget)
    if (grantedThread !== undefined && grantedThread !== thread)
      return yield* new CloudError({
        operation: "timers/resolve",
        reason: "WrongExecution",
      })
    return {
      key,
      plugin,
      machineId: config.machineId,
      thread,
      prompt: input.prompt,
      label: input.label,
      mention: input.mention ?? null,
    }
  })
  const inspect = (id: string) =>
    request("/api/timers/inspect", { timerId: id }, State).pipe(
      Effect.catchIf(
        (error) => error.status === 404,
        () => Effect.succeed(null),
      ),
    )
  const schedule = Effect.fn("CloudExecutor.Timers.schedule")(function* (
    input: Parameters<Turns["Service"]["schedule"]>[0],
  ) {
    const id = timerId(input.name)
    let at: number
    let recurrence: (typeof Definition.Type)["recurrence"]
    if ("at" in input) {
      at = DateTime.toEpochMillis(input.at)
      recurrence = null
    } else {
      const parsed = Cron.parse(input.cron, input.timezone)
      if (Result.isFailure(parsed))
        return yield* new CloudError({
          operation: "timers/schedule",
          reason: "InvalidInput",
        })
      const now = yield* Clock.currentTimeMillis
      at = yield* Effect.try({
        try: () => Cron.next(parsed.success, now).getTime(),
        catch: () =>
          new CloudError({
            operation: "timers/schedule",
            reason: "InvalidInput",
          }),
      })
      recurrence = { cron: input.cron, timezone: input.timezone }
    }
    const previous = yield* inspect(id)
    yield* request(
      "/api/timers/save",
      {
        timerId: id,
        command: {
          operationId: randomUUID(),
          expectedRevision: previous?.revision ?? 0,
          definition: {
            run: yield* run(`timer/${fingerprint(id)}`, input, input.name),
            at,
            recurrence,
          },
        },
      },
      Schema.Int,
    )
  }, Effect.orDie)
  const cancel = Effect.fn("CloudExecutor.Timers.cancel")(function* (
    name: string,
  ) {
    const id = timerId(name)
    const previous = yield* inspect(id)
    if (previous === null || previous.desired === null) return
    yield* request(
      "/api/timers/cancel",
      {
        timerId: id,
        command: {
          operationId: randomUUID(),
          expectedRevision: previous.revision,
        },
      },
      Schema.Int,
    )
  }, Effect.orDie)
  const queueForTimer = Effect.fn("CloudExecutor.Timers.queueForTimer")(
    function* (name: string, input: Parameters<Turns["Service"]["queue"]>[0]) {
      yield* request(
        "/api/timers/queue",
        {
          timerId: timerId(name),
          command: {
            run: yield* run(
              `timer-queued/${fingerprint([plugin, name, randomUUID()])}`,
              input,
              name,
            ),
          },
        },
        Schema.Null,
      )
    },
    Effect.orDie,
  )
  const scheduled = Effect.fn("CloudExecutor.Timers.scheduled")(function* () {
    const timers: Array<import("../Turns.ts").Timer> = []
    let after: string | null = null
    for (;;) {
      const page: typeof Page.Type = yield* request(
        "/api/timers/list",
        { after, limit: 16 },
        Page,
      )
      for (const { timerId: id, state } of page.timers) {
        const desired = state.desired
        const identity = parseTimerId(id)
        if (
          desired === null ||
          state.ownerMachineId !== config.machineId ||
          desired.run.plugin !== plugin ||
          identity === null ||
          identity.machineId !== config.machineId ||
          identity.plugin !== plugin
        )
          continue
        const thread = yield* threads.decode(desired.run.thread)
        timers.push({
          name: identity.name,
          thread,
          prompt: desired.run.prompt,
          label: desired.run.label,
          ...(desired.run.mention === null
            ? {}
            : { mention: desired.run.mention }),
          schedule: desired.recurrence ?? {
            at: DateTime.toUtc(DateTime.makeUnsafe(desired.at)),
          },
          nextRun: DateTime.toUtc(DateTime.makeUnsafe(desired.at)),
        })
      }
      if (page.next === null) return timers
      if (page.next === after)
        return yield* new CloudError({
          operation: "timers/list",
          reason: "InvalidResponse",
        })
      after = page.next
    }
  }, Effect.orDie)
  return { schedule, cancel, queueForTimer, scheduled }
})
