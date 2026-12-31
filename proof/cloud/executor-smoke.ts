import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Agent from "clanka/Agent"
import * as Compaction from "clanka/Compaction"
import {
  Clock,
  Cause,
  Context,
  Deferred,
  DateTime,
  Effect,
  Exit,
  Layer,
  Option,
  Schema,
  Stream,
} from "effect"
import {
  LanguageModel,
  Model,
  Prompt,
  Response,
  Tool,
  Toolkit,
} from "effect/ai"
import { Chat, ChatTest, ChatThread } from "effect/chat"
import { FetchHttpClient } from "effect/http"
import { KeyValueStore } from "effect/persistence"
import { adapter as clientAdapter } from "../../src/executor/Client.ts"
import { layer as cloudStateLayer } from "../../src/executor/CloudState.ts"
import * as Config from "../../src/executor/Config.ts"
import {
  Executor,
  layer as executorLayer,
} from "../../src/executor/Executor.ts"
import * as Machine from "../../src/executor/Machine.ts"
import * as P from "../../src/executor/Protocol.ts"
import { Readiness, fromPlugins } from "../../src/executor/Readiness.ts"
import { TurnExecutor } from "../../src/executor/TurnExecutor.ts"
import * as Wire from "../../src/executor/WireClient.ts"
import * as WireProtocol from "../../src/executor/Wire.ts"
import * as HistoryCodec from "../../src/executor/HistoryCodec.ts"
import * as Timers from "../../src/executor/Timers.ts"
import * as PluginTurns from "../../src/executor/PluginTurns.ts"
import * as PluginKV from "../../src/executor/PluginKV.ts"
import * as CronKV from "../../src/executor/CronKV.ts"
import * as Jobs from "../../src/plugins/cron/Jobs.ts"
import cronPlugin from "../../src/plugins/cron/index.ts"
import * as Native from "../../src/executor/Native.ts"
import * as Reset from "../../src/executor/Reset.ts"
import * as ResetControl from "../../src/executor/ResetControl.ts"
import { TimerTarget } from "../../src/executor/LocalSessionLive.ts"
import * as ActiveExecution from "../../src/executor/ActiveExecution.ts"
import * as Clanka from "../../src/executor/Clanka.ts"
import * as LocalSessionLive from "../../src/executor/LocalSessionLive.ts"
import * as RemoteActivity from "../../src/executor/Activity.ts"
import * as RemoteNotices from "../../src/executor/Notices.ts"
import * as Plugin from "../../src/Plugin.ts"
import * as PublicSession from "../../src/Session.ts"
import type { Connection } from "../../src/Connections.ts"
import { Turns } from "../../src/Turns.ts"
import * as Plugins from "../../src/daemon/Plugins.ts"
import * as Models from "../../src/daemon/Model.ts"
import * as Environment from "../../src/daemon/Environment.ts"
import * as Volume from "../../src/daemon/Volume.ts"
import * as Format from "../../src/daemon/Format.ts"
import * as Once from "../../src/daemon/Once.ts"
import * as NativeNotices from "../../src/daemon/Notices.ts"
import { Chats } from "../../src/daemon/Chats.ts"
import { defaults } from "../../src/Timings.ts"
import {
  historyEvidence,
  imageByteLength,
  makeImage,
  unicodeText,
} from "../../cloud/test/fixtures/e2e-history.ts"

const Input = Schema.Struct({
  url: Schema.String,
  machineId: P.Id,
  token: Schema.NonEmptyString,
  directory: Schema.NonEmptyString,
  incarnationId: P.Id,
  mode: Schema.Literals([
    "checkpoint",
    "resume",
    "timers",
    "timers-import",
    "native-timers",
    "native-cron",
  ]),
  target: Schema.optionalKey(
    Schema.Struct({
      workspaceId: Schema.NonEmptyString,
      connectionId: Schema.NonEmptyString,
      actorId: Schema.NonEmptyString,
      threadId: Schema.NonEmptyString,
    }),
  ),
  sourceConnectionId: Schema.optionalKey(Schema.NonEmptyString),
})
let fixtureCredential = ""
const safeDiagnostic = (cause: Cause.Cause<unknown>) =>
  fixtureCredential.length === 0
    ? "Fixture input validation failed"
    : Cause.pretty(cause)
        .replaceAll(fixtureCredential, "[redacted]")
        .slice(-4000)
class SmokeError extends Schema.TaggedError<SmokeError>()("SmokeError", {
  reason: Schema.Literals(["Input", "Notification", "Restore"]),
}) {}
const Message = Schema.toCodecJson(Prompt.Message)
const encode = Effect.fnUntraced(function* (
  messages: ReadonlyArray<Schema.Json>,
) {
  const result = yield* Effect.tryPromise({
    try: () => HistoryCodec.encode(messages),
    catch: () =>
      new P.CloudError({
        operation: "fixture-codec",
        reason: "InvalidResponse",
      }),
  })
  if (!result.ok)
    return yield* new P.CloudError({
      operation: "fixture-codec",
      reason: "InvalidResponse",
    })
  return result.value
})
const inspectHistory = Effect.fnUntraced(function* (
  history: ReadonlyArray<Schema.Json>,
) {
  const decoded = yield* Schema.decodeEffect(Schema.Array(Message))(
    history,
  ).pipe(
    Effect.mapError(
      () =>
        new P.CloudError({
          operation: "fixture-history",
          reason: "InvalidResponse",
        }),
    ),
  )
  const message = decoded[1]
  if (message?.role !== "user" || typeof message.content === "string")
    return yield* new P.CloudError({
      operation: "fixture-image",
      reason: "InvalidResponse",
    })
  const file = message.content.find((part) => part.type === "file")
  const text = message.content.find((part) => part.type === "text")
  if (
    file?.type !== "file" ||
    !(file.data instanceof Uint8Array) ||
    file.data.byteLength !== imageByteLength ||
    text?.type !== "text"
  )
    return yield* new P.CloudError({
      operation: "fixture-image",
      reason: "InvalidResponse",
    })
  return historyEvidence(history, file.data, text.text)
})
const notify = (event: Schema.Json) =>
  Effect.callback<void, P.CloudError>((resume) => {
    if (process.send === undefined) {
      resume(
        Effect.fail(
          new P.CloudError({ operation: "ipc", reason: "LocalExecution" }),
        ),
      )
      return
    }
    process.send(event, (error) =>
      resume(
        error === null
          ? Effect.void
          : Effect.fail(
              new P.CloudError({ operation: "ipc", reason: "LocalExecution" }),
            ),
      ),
    )
  })

const NativeCommand = Schema.TaggedUnion({
  Pass: {},
  Continue: {},
  Reject: {},
  QueueSecurity: {},
  Stop: {},
  Activate: {},
  QueueCron: {},
  ResetPass: {},
  ReleaseAfter: {},
  Stats: {},
})

const nativeTimers = Effect.fn("ExecutorSmoke.nativeTimers")(function* (
  config: Config.Config,
  input: typeof Input.Type,
  version: string,
) {
  const target = input.target
  if (target === undefined) return yield* new SmokeError({ reason: "Input" })
  const cronMode = input.mode === "native-cron"
  const pluginName = cronMode ? "cron" : "fixture-plugin"
  const pending: unknown[] = []
  let waiting: ((message: unknown) => void) | undefined
  const listen = (message: unknown) => {
    if (waiting === undefined) pending.push(message)
    else {
      const resume = waiting
      waiting = undefined
      resume(message)
    }
  }
  process.on("message", listen)
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => process.off("message", listen)),
  )
  const command = () =>
    Effect.tryPromise({
      try: () =>
        pending.length > 0
          ? Promise.resolve(pending.shift())
          : new Promise<unknown>((resolve) => {
              waiting = resolve
            }),
      catch: () => new SmokeError({ reason: "Input" }),
    }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(NativeCommand)))
  const chatContext = yield* Layer.build(
    ChatTest.layer({ platform: "discord" }),
  )
  const externalChat = Context.get(chatContext, ChatTest.ChatTest)
  const chat = Context.get(chatContext, Chat.Chat)
  const thread = yield* externalChat.makeThread("direct")
  if (cronMode) {
    yield* notify({
      _tag: "ChatReady",
      effectVersion: version,
      threadId: thread.id,
      externalPlatform: "effect/chat ChatTest",
    })
    const next = yield* command()
    if (next._tag !== "Activate")
      return yield* Effect.die("Expected cron activation after import")
  }
  const chats = Chats.of({
    get: () => Effect.succeed(chat),
    format: () => Effect.succeed(Format.of("discord")),
    ready: () => Effect.void,
    connected: Effect.void,
  })
  const connections = (): ReadonlyArray<Connection> =>
    [
      ...new Set([
        target.connectionId,
        input.sourceConnectionId ?? target.connectionId,
      ]),
    ].map((name) => ({
      name,
      kind: "discord",
      owners: [target.actorId],
    }))
  const activeContext = yield* Layer.build(ActiveExecution.layer)
  const active = Context.get(activeContext, ActiveExecution.ActiveExecution)
  const cronStoreContext = yield* Layer.build(
    CronKV.layer(config, target.workspaceId, pluginName, active.current, {
      workspaceId: target.workspaceId,
      connectionId: target.connectionId,
      actorId: target.actorId,
    }),
  )
  const storeContext = cronMode
    ? cronStoreContext
    : yield* Layer.build(PluginKV.layer(config, target.workspaceId, pluginName))
  const kv = Context.get(storeContext, KeyValueStore.KeyValueStore)
  const sources = new Map<string, typeof TimerTarget.Type>()
  const remote = yield* PluginTurns.client(config)
  const pluginTurns = yield* PluginTurns.make(config, {
    workspaceId: target.workspaceId,
    plugin: pluginName,
    address: (value) =>
      Effect.succeed({
        connectionId: target.connectionId,
        actorId: target.actorId,
        threadId: value.id,
      }),
  })
  const timers = yield* Timers.make(config, active.current, pluginName, {
    background: target,
    encode: Effect.fnUntraced(function* (value, resolved) {
      if (resolved !== undefined) {
        yield* kv
          .set(
            `native-timer-thread/${resolved.canonical}`,
            JSON.stringify(resolved),
          )
          .pipe(Effect.orDie)
        return resolved.canonical
      }
      const session = yield* remote.resolve({ ...target, threadId: value.id })
      return session.threadId
    }),
    decode: Effect.fnUntraced(function* (canonical) {
      const stored = yield* kv.get(`native-timer-thread/${canonical}`).pipe(
        Effect.mapError(
          () =>
            new P.CloudError({
              operation: "native-timer-store",
              reason: "InvalidResponse",
            }),
        ),
      )
      const value = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(TimerTarget),
      )(stored).pipe(
        Effect.mapError(
          () =>
            new P.CloudError({
              operation: "native-timer-source",
              reason: "InvalidResponse",
            }),
        ),
      )
      if (value.canonical !== canonical)
        return yield* new P.CloudError({
          operation: "native-timer-source",
          reason: "WrongExecution",
        })
      return ChatThread.make(value.source.platform, value.source.threadId)
    }),
  })
  const turns = Turns.of({
    start: pluginTurns.start,
    queue: (value) =>
      value.timer === undefined
        ? pluginTurns.queue(value)
        : timers.queueForTimer(value.timer, value),
    schedule: timers.schedule,
    cancel: timers.cancel,
    scheduled: timers.scheduled,
  })
  let continueProbe: Deferred.Deferred<typeof NativeCommand.Type> | undefined
  let rejected = false
  const toolkit = Toolkit.make(
    Tool.make("nativeTimerProbe", {
      description: "Verifies native timer source and execution authority.",
      parameters: Tool.EmptyParams,
      success: Schema.String,
      dependencies: [PublicSession.CurrentSession],
    }),
  )
  const plugin = Plugin.make(
    Plugin.toolkit(toolkit).pipe(
      Layer.provide(
        toolkit.toLayer(
          Effect.gen(function* () {
            const service = yield* Turns
            return toolkit.of({
              nativeTimerProbe: Effect.fn("ExecutorSmoke.nativeTimerProbe")(
                function* () {
                  const current = yield* PublicSession.CurrentSession
                  const currentTurn = yield* current.turn
                  if (Option.isNone(currentTurn))
                    return yield* Effect.die("Missing real native turn")
                  const binding = yield* active.current
                  const publicTurn = currentTurn.value
                  if (!cronMode) {
                    yield* service.schedule({
                      name: "active-authority-probe",
                      thread: publicTurn.session.thread,
                      at: DateTime.toUtc(
                        DateTime.makeUnsafe(
                          (yield* Clock.currentTimeMillis) + 3_600_000,
                        ),
                      ),
                      prompt: "Authority probe",
                      label: "Authority probe",
                    })
                    yield* service.cancel("active-authority-probe")
                  }
                  const listed = yield* service.scheduled()
                  const source = sources.get(publicTurn.session.id)
                  if (
                    source === undefined ||
                    publicTurn.origin._tag !== "Plugin"
                  )
                    return yield* Effect.die(
                      "Missing actual prepared timer source",
                    )
                  const probeCommand = cronMode
                    ? yield* Deferred.make<typeof NativeCommand.Type>()
                    : undefined
                  continueProbe = probeCommand
                  yield* notify({
                    _tag: "NativeRunning",
                    execution: binding.execution,
                    thread: ChatThread.toString(publicTurn.session.thread),
                    canonical: source.canonical,
                    connectionId: source.source.connection,
                    actorId: source.source.actorId,
                    name:
                      publicTurn.origin.timer?.name ??
                      publicTurn.origin.queuedFor ??
                      "",
                    scheduledAt:
                      publicTurn.origin.timer === undefined
                        ? null
                        : DateTime.toEpochMillis(
                            publicTurn.origin.timer.scheduledAt,
                          ),
                    listed: listed.map((timer) => ({
                      name: timer.name,
                      thread: ChatThread.toString(timer.thread),
                      prompt: timer.prompt,
                    })),
                  })
                  const next =
                    probeCommand === undefined
                      ? yield* command()
                      : yield* Deferred.await(probeCommand)
                  continueProbe = undefined
                  if (next._tag === "Reject") {
                    rejected = true
                    const outcome = yield* Effect.exit(service.scheduled())
                    yield* notify({
                      _tag: "NativeRejected",
                      rejected: Exit.isFailure(outcome),
                    })
                    if (Exit.isSuccess(outcome))
                      return yield* Effect.die("Stale execution downgraded")
                  } else if (next._tag !== "Continue") {
                    return yield* Effect.die(
                      "Expected native completion command",
                    )
                  }
                  return "Native source and authority verified"
                },
                Effect.orDie,
              ),
            })
          }),
        ),
      ),
    ),
  )
  const redaction = Once.make(defaults.onceWait)
  const notices = yield* RemoteNotices.make({
    config,
    workspaceId: target.workspaceId,
    connections: () => [target.connectionId],
    destination: undefined,
    dispatch: {
      post: NativeNotices.post(chats, connections),
      direct: NativeNotices.directMessage(chats, connections),
    },
  })
  const activity = yield* RemoteActivity.make(config)
  let calls = 0
  let resetCount = 0
  const afterLifecycle: string[] = []
  const afterRelease = yield* Deferred.make<void>()
  const observer = Plugin.make(
    Layer.mergeAll(
      Plugin.afterTurn((ended) =>
        cronMode
          ? Effect.gen(function* () {
              afterLifecycle.push(`after-start/${ended.turn.session.id}`)
              yield* notify({
                _tag: "NativeHook",
                event: "after-start",
                sessionId: ended.turn.session.id,
                calls,
              })
              yield* Deferred.await(afterRelease)
              afterLifecycle.push(`after-end/${ended.turn.session.id}`)
              yield* notify({
                _tag: "NativeHook",
                event: "after-end",
                sessionId: ended.turn.session.id,
                calls,
              })
            }).pipe(
              Effect.onExit((exit) =>
                Effect.sync(() => {
                  afterLifecycle.push(
                    Exit.isFailure(exit)
                      ? `after-exit/${safeDiagnostic(exit.cause)}`
                      : "after-exit/success",
                  )
                }),
              ),
            )
          : Effect.void,
      ),
      Plugin.onSession((event) =>
        cronMode && event._tag === "Reset"
          ? Effect.gen(function* () {
              resetCount++
              yield* notify({
                _tag: "NativeHook",
                event: "reset",
                sessionId: event.session.id,
                calls,
              })
            })
          : Effect.void,
      ),
    ),
  )
  const host = yield* Plugins.make({
    entries: [
      ...(cronMode
        ? [
            { name: "cron", plugin: cronPlugin },
            { name: "observer", plugin: observer },
          ]
        : []),
      { name: "fixture-plugin", plugin },
    ],
    owners: () => [`discord:${target.actorId}`],
    reserved: new Set(),
    timezone: () => "UTC",
    timings: defaults,
    stopping: () => undefined,
    notices: notices.service,
    turns: () => turns,
    scrubBuildError: (_, error) => Effect.succeed(error),
    persistence: {
      store: (name) =>
        name === "cron"
          ? Layer.succeedContext(storeContext)
          : Layer.succeed(KeyValueStore.KeyValueStore, kv),
      activity,
    },
  }).pipe(Effect.provide(Chat.layer))
  yield* host.ready
  const model = yield* LanguageModel.make({
    generateText: () => Effect.die("Native smoke uses streaming"),
    streamText: () => {
      calls++
      const usage = new Response.Usage({
        inputTokens: { total: 3, uncached: 3, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 2, text: 2, reasoning: 0 },
      })
      return calls % 2 === 1
        ? Stream.make(
            Response.makePart("tool-call", {
              id: `native-probe-${calls}`,
              name: "execute",
              params: {
                script: cronMode
                  ? `const task = await bash({description:"production reset background",command:${JSON.stringify(`${JSON.stringify(process.execPath)} -e ${JSON.stringify("const fs=require('node:fs');fs.writeFileSync('background-pid',String(process.pid));fs.watch('.',()=>{})")}`)},background:true}); console.log(task.id); console.log(await nativeTimerProbe({}))`
                  : "console.log(await nativeTimerProbe({}))",
              },
              providerExecuted: false,
            }),
            Response.makePart("finish", { reason: "tool-calls", usage }),
          )
        : Stream.make(
            Response.makePart("text-start", { id: "native-answer" }),
            Response.makePart("text-delta", {
              id: "native-answer",
              delta: "Imported native timer completed",
            }),
            Response.makePart("text-end", { id: "native-answer" }),
            Response.makePart("finish", { reason: "stop", usage }),
          )
    },
  })
  const modelLayer = Layer.mergeAll(
    Layer.succeed(LanguageModel.LanguageModel, model),
    Layer.succeed(Model.ProviderName, "fixture"),
    Layer.succeed(Model.ModelName, "fixture"),
  )
  const volume = Volume.make(
    input.directory,
    `${input.directory}/run/chad.sock`,
  )
  const settings = yield* Models.read(
    input.directory,
    Environment.read({
      CHAD_DATA: input.directory,
      CHAD_MODEL: "openai-compat/fixture",
    }),
  )
  const models = Layer.succeed(Models.Models, {
    settings: () => settings,
    prepare: () =>
      Effect.succeed({
        generation: 1,
        layer: Layer.mergeAll(
          modelLayer,
          Agent.layerSubagentModel(modelLayer),
          Compaction.layerSummarizerModel(modelLayer),
        ),
      }),
    change: () => Effect.die("Native smoke does not change model settings"),
    title: () => Effect.die("Native smoke does not generate titles"),
  })
  const taskState = yield* WireProtocol.taskState(config)
  const resetHandler = yield* Deferred.make<Reset.Handler>()
  const native = LocalSessionLive.layer(config, {
    volume,
    timezone: () => "UTC",
    skills: [],
    persona: "",
    safe: false,
    workspaceEnabled: false,
    redaction,
    environment: {},
    ...(cronMode ? { taskState } : {}),
    turn: LocalSessionLive.prepareTurn({
      reads: () => chat,
      sources,
      timerStores: new Map([[pluginName, kv]]),
      reset: (session, marker, source) =>
        Effect.flatMap(Deferred.await(resetHandler), (handler) =>
          handler(session, marker, source),
        ),
    }),
    target: (execution) => sources.get(execution.sessionId)?.source,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        models,
        Layer.succeed(Plugins.Plugins, host),
        Layer.succeed(Chats, chats),
        Layer.succeedContext(activeContext),
      ),
    ),
  )
  const machine = Layer.succeedContext(
    yield* Layer.build(
      Machine.layer({
        directory: input.directory,
        machineId: input.machineId,
        incarnationId: input.incarnationId,
      }),
    ),
  )
  const transport = Wire.layer(config)
  const readiness = fromPlugins(
    new Set(
      cronMode ? ["cron", "fixture-plugin", "observer"] : ["fixture-plugin"],
    ),
  ).pipe(Layer.provide(Layer.succeed(Plugins.Plugins, host)))
  const readinessContext = yield* Layer.build(readiness)
  const wireContext = yield* Layer.build(transport)
  const wire = Context.get(wireContext, Wire.WireClient)
  yield* wire.connect({
    machineId: input.machineId,
    incarnationId: input.incarnationId,
    protocolVersion: 1,
  })
  yield* wire.reportCapabilities({
    machineId: input.machineId,
    incarnationId: input.incarnationId,
    capabilities: yield* Context.get(readinessContext, Readiness).current,
  })
  const state = cloudStateLayer.pipe(
    Layer.provide(Layer.merge(transport, machine)),
  )
  const client = clientAdapter.pipe(
    Layer.provide(Layer.merge(transport, state)),
  )
  const nativeContext = yield* Layer.build(native)
  const sessionControl = Context.get(nativeContext, Native.SessionControl)
  const resetClient = yield* ResetControl.client.pipe(
    Effect.provide(Layer.merge(transport, machine)),
  )
  const inspectReset = ResetControl.inspect({
    client: resetClient,
    sessionControl,
  })
  const onReset = yield* Reset.make({
    workspaceId: target.workspaceId,
    sessionsDirectory: volume.sessions,
    sessionControl,
    plugins: host,
    beforeClaim: inspectReset,
    claimReset: resetClient.claim,
  })
  yield* Deferred.succeed(resetHandler, onReset)
  const resets = ResetControl.make({
    client: resetClient,
    inspect: inspectReset,
    reset: onReset,
    resolve: Effect.fnUntraced(function* (item) {
      const sourceTarget = item.target
      if (sourceTarget === null)
        return yield* Effect.die("Missing reset target")
      const source = {
        connection: sourceTarget.connectionId,
        platform: "discord",
        threadId: sourceTarget.threadId,
        actorId: sourceTarget.actorId,
      } satisfies typeof TimerTarget.Type.source
      const resetThread = ChatThread.make(source.platform, source.threadId)
      const info = yield* chat.getThread(resetThread).pipe(Effect.orDie)
      return {
        source,
        session: {
          id: item.session.sessionId,
          thread: resetThread,
          kind: info.kind,
          directory: `${volume.sessions}/${encodeURIComponent(item.session.sessionId).replaceAll(".", "%2E")}`,
        },
      }
    }),
  })
  if (cronMode) yield* resets.run.pipe(Effect.forkScoped)
  const executorContext = yield* Layer.build(
    executorLayer.pipe(
      Layer.provide(
        Layer.mergeAll(
          client,
          machine,
          Clanka.layer.pipe(Layer.provide(Layer.succeedContext(nativeContext))),
          Layer.succeedContext(readinessContext),
        ),
      ),
    ),
  )
  const executor = Context.get(executorContext, Executor)
  yield* notify(
    cronMode
      ? {
          _tag: "NativeReady",
          plugins: host.status().map((entry) => entry.name),
          diagnostic: JSON.stringify(host.skipped()),
        }
      : {
          _tag: "ChatReady",
          effectVersion: version,
          threadId: thread.id,
          externalPlatform: "effect/chat ChatTest",
        },
  )
  for (;;) {
    const next = yield* command()
    if (next._tag === "Stop") return
    if (next._tag === "Stats") {
      yield* notify({ _tag: "NativeStats", resets: resetCount, calls })
      continue
    }
    if (cronMode && (next._tag === "Continue" || next._tag === "Reject")) {
      if (continueProbe === undefined)
        return yield* Effect.die("Missing running probe")
      yield* Deferred.succeed(continueProbe, next)
      continue
    }
    if (next._tag === "ReleaseAfter") {
      yield* Deferred.succeed(afterRelease, undefined)
      continue
    }
    if (next._tag === "ResetPass") {
      yield* resets.pass()
      continue
    }
    if (next._tag === "QueueCron") {
      const persistence = Context.get(cronStoreContext, Jobs.Persistence)
      const jobs = yield* persistence.all
      const job = jobs[0]
      if (job === undefined) return yield* Effect.die("Missing shared cron job")
      yield* turns.queue({
        timer: Jobs.timerName(job),
        thread: Jobs.threadOf(job),
        prompt: job.prompt,
        label: job.name,
      })
      yield* notify({
        _tag: "NativeCronQueued",
        name: job.name,
        targetMachineId: persistence.target(job) ?? "",
      })
      continue
    }
    if (next._tag === "QueueSecurity") {
      yield* turns.queue({
        timer: "native-security",
        thread,
        prompt: "Native authority rejection",
        label: "Security",
      })
      yield* notify({ _tag: "NativeQueued" })
      continue
    }
    if (next._tag !== "Pass")
      return yield* Effect.die("Expected native pass command")
    const pass = Effect.gen(function* () {
      const result = yield* Effect.exit(executor.pass)
      let diagnostic: string | undefined
      if (cronMode) {
        diagnostic = JSON.stringify({
          afterLifecycle,
          execution: Exit.isFailure(result)
            ? safeDiagnostic(result.cause)
            : "success",
        })
      } else if (Exit.isFailure(result)) {
        diagnostic = safeDiagnostic(result.cause)
      }
      yield* notify({
        _tag: "NativePass",
        succeeded: Exit.isSuccess(result),
        rejected,
        ...(diagnostic === undefined ? {} : { diagnostic }),
      })
      if (Exit.isFailure(result) && !rejected)
        return yield* Effect.failCause(result.cause)
    })
    if (cronMode) yield* pass.pipe(Effect.forkScoped)
    else yield* pass
  }
})

const program = Effect.gen(function* () {
  const input = yield* Effect.try({
    try: () => readFileSync(0, "utf8"),
    catch: () => new SmokeError({ reason: "Input" }),
  }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Input))),
  )
  fixtureCredential = input.token
  const metadata: unknown = createRequire(import.meta.url)(
    "effect/package.json",
  )
  const { version } = yield* Schema.decodeUnknownEffect(
    Schema.Struct({
      version: Schema.String.check(Schema.isPattern(/^4\./)),
    }),
  )(metadata)
  const config = yield* Config.read({
    CHAD_CLOUD_URL: input.url,
    CHAD_CLOUD_MACHINE_ID: input.machineId,
    CHAD_CLOUD_MACHINE_TOKEN: input.token,
  })
  if (config === undefined) return yield* new SmokeError({ reason: "Input" })
  if (input.mode === "native-timers" || input.mode === "native-cron") {
    return yield* nativeTimers(config, input, version).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          FetchHttpClient.layer,
          Layer.succeed(
            DateTime.CurrentTimeZone,
            DateTime.zoneMakeNamedUnsafe("UTC"),
          ),
        ),
      ),
    )
  }
  if (input.mode === "timers" || input.mode === "timers-import") {
    const target = input.target
    if (target === undefined) return yield* new SmokeError({ reason: "Input" })
    return yield* Effect.gen(function* () {
      const remote = yield* PluginTurns.client(config)
      const kv = yield* KeyValueStore.KeyValueStore
      const active = yield* ActiveExecution.ActiveExecution
      const mappings = new Map<string, ChatThread.ChatThread>()
      const timers = yield* Timers.make(
        config,
        active.current,
        "fixture-plugin",
        {
          background: target,
          encode: Effect.fnUntraced(function* (thread) {
            const session = yield* remote.resolve({
              ...target,
              threadId: thread.id,
            })
            mappings.set(session.threadId, thread)
            return session.threadId
          }),
          decode: Effect.fnUntraced(function* (canonical) {
            const thread = mappings.get(canonical)
            if (thread !== undefined) return thread
            const stored = yield* kv
              .get(`native-timer-thread/${canonical}`)
              .pipe(
                Effect.mapError(
                  () =>
                    new P.CloudError({
                      operation: "fixture-timer-store",
                      reason: "InvalidResponse",
                    }),
                ),
              )
            const mapping = yield* Schema.decodeUnknownEffect(
              Schema.fromJsonString(TimerTarget),
            )(stored).pipe(
              Effect.mapError(
                () =>
                  new P.CloudError({
                    operation: "fixture-timer-thread",
                    reason: "InvalidResponse",
                  }),
              ),
            )
            if (mapping.canonical !== canonical) {
              return yield* new P.CloudError({
                operation: "fixture-timer-thread",
                reason: "InvalidResponse",
              })
            }
            return ChatThread.make(
              mapping.source.platform,
              mapping.source.threadId,
            )
          }),
        },
      )
      const thread = ChatThread.make("discord", target.threadId)
      const run = {
        thread,
        prompt: "Production timer dispatch",
        label: "Acceptance",
      }
      if (input.mode === "timers") {
        const now = yield* Clock.currentTimeMillis
        yield* timers.schedule({
          ...run,
          name: "production-scheduled",
          at: DateTime.toUtc(DateTime.makeUnsafe(now + 3_600_000)),
        })
      }
      const scheduled = yield* timers.scheduled()
      if (input.mode === "timers") {
        yield* timers.cancel("production-scheduled")
        yield* timers.queueForTimer("production-acceptance", run)
      }
      const cancelled = input.mode === "timers" ? yield* timers.scheduled() : []
      yield* notify({
        _tag: "Timers",
        effectVersion: version,
        scheduled: scheduled.map((timer) => ({
          name: timer.name,
          thread: ChatThread.toString(timer.thread),
          prompt: timer.prompt,
        })),
        cancelled: cancelled.map((timer) => timer.name),
      })
    }).pipe(
      Effect.provide(
        Layer.merge(
          ActiveExecution.layer,
          PluginKV.layer(config, target.workspaceId, "fixture-plugin").pipe(
            Layer.provideMerge(FetchHttpClient.layer),
          ),
        ),
      ),
    )
  }
  const machine = Machine.layer({
    directory: input.directory,
    machineId: input.machineId,
    incarnationId: input.incarnationId,
  }).pipe(Layer.provide(NodeFileSystem.layer))
  const transport = Wire.layer(config).pipe(
    Layer.provide(FetchHttpClient.layer),
  )
  const state = cloudStateLayer.pipe(
    Layer.provide(Layer.merge(transport, machine)),
  )
  const client = clientAdapter.pipe(
    Layer.provide(Layer.merge(transport, state)),
  )
  const turns = Layer.succeed(
    TurnExecutor,
    TurnExecutor.of({
      run: Effect.fn("ExecutorSmoke.run")(
        function* (execution, snapshot, authority) {
          yield* authority.beforeAction
          if (input.mode === "resume") {
            if (
              !snapshot.resumed ||
              snapshot.committedThrough < 2 ||
              snapshot.usage.inputTokens !== 7 ||
              snapshot.usage.outputTokens !== 3
            ) {
              return yield* new P.CloudError({
                operation: "fixture-restore",
                reason: "InvalidResponse",
              })
            }
            const { history, ...metadata } = snapshot
            const evidence = yield* inspectHistory(history)
            yield* notify({
              _tag: "Restored",
              effectVersion: version,
              execution,
              snapshot: metadata,
              history: evidence,
            })
            const assistant = yield* Schema.encodeEffect(Message)(
              Prompt.assistantMessage({
                content: [Prompt.textPart({ text: "Resumed fixture answer" })],
              }),
            ).pipe(
              Effect.mapError(
                () =>
                  new P.CloudError({
                    operation: "fixture-message",
                    reason: "InvalidResponse",
                  }),
              ),
            )
            yield* authority.checkpoint({
              _tag: "HistoryAppended",
              messages: [assistant],
              environment: { fixture: "resumed" },
            })
            yield* authority.checkpoint({
              _tag: "Usage",
              usage: {
                inputTokens: snapshot.usage.inputTokens + 2,
                outputTokens: snapshot.usage.outputTokens + 1,
                cacheRead: snapshot.usage.cacheRead,
                cacheWrite: snapshot.usage.cacheWrite,
                contextTokens: 12,
              },
            })
            return { _tag: "Answered", summary: "cross-runtime complete" }
          }
          yield* authority.checkpoint({
            _tag: "HistoryAppended",
            messages: [
              { role: "user", content: "Persisted before native crash" },
            ],
            environment: { fixture: "checkpointed" },
          })
          yield* authority.checkpoint({
            _tag: "Usage",
            usage: {
              inputTokens: 7,
              outputTokens: 3,
              cacheRead: 1,
              cacheWrite: 2,
              contextTokens: 10,
            },
          })
          const original = yield* Schema.encodeEffect(Schema.Array(Message))([
            Prompt.userMessage({
              content: [
                Prompt.textPart({ text: "Persisted before native crash" }),
              ],
            }),
            Prompt.userMessage({
              content: [
                Prompt.textPart({ text: unicodeText() }),
                Prompt.filePart({
                  mediaType: "image/png",
                  fileName: "original-🖼️.png",
                  data: makeImage(),
                }),
              ],
            }),
          ]).pipe(
            Effect.mapError(
              () =>
                new P.CloudError({
                  operation: "fixture-message",
                  reason: "InvalidResponse",
                }),
            ),
          )
          const records = yield* encode(original)
          let committedThrough = snapshot.committedThrough + 2
          let chunks = 0
          for (let offset = 0; offset < records.length; offset += 6) {
            yield* authority.checkpoint({
              _tag: "HistoryReplacementChunk",
              replacementId: `committed-image/${execution.attemptId}`,
              chunk: chunks,
              final: offset + 6 >= records.length,
              messages: records.slice(offset, offset + 6),
              environment: { fixture: "checkpointed" },
            })
            committedThrough++
            chunks++
          }
          const staged = yield* encode([
            { role: "user", content: `UNCOMMITTED:${unicodeText()}` },
          ])
          yield* authority.checkpoint({
            _tag: "HistoryReplacementChunk",
            replacementId: `incomplete-image/${execution.attemptId}`,
            chunk: 0,
            final: false,
            messages: staged.slice(0, 6),
            environment: { fixture: "uncommitted" },
          })
          committedThrough++
          yield* notify({
            _tag: "Checkpointed",
            effectVersion: version,
            execution,
            committedThrough,
            transportRecords: records.length,
            replacementChunks: chunks,
            stagedRecords: Math.min(staged.length, 6),
            history: yield* inspectHistory(original),
          })
          return yield* Effect.never
        },
      ),
    }),
  )
  const executor = executorLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        client,
        machine,
        turns,
        Layer.succeed(Readiness, { current: Effect.succeed([]) }),
      ),
    ),
  )
  yield* Effect.gen(function* () {
    const runtime = yield* Executor
    yield* runtime.pass
    yield* notify({ _tag: "Done", effectVersion: version })
  }).pipe(Effect.provide(executor), Effect.scoped)
}).pipe(
  Effect.catchTag("CloudExecutorError", (error) =>
    notify({
      _tag: "Failed",
      operation: error.operation,
      reason: error.reason,
      remoteReason: error.remoteReason ?? null,
    }).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          process.exitCode = 1
        }),
      ),
    ),
  ),
  Effect.catchCause((cause) =>
    notify({
      _tag: "Failed",
      operation: "fixture",
      reason: "SmokeExecution",
      diagnostic: safeDiagnostic(cause),
    }).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          process.exitCode = 1
        }),
      ),
    ),
  ),
)

await Effect.runPromise(program)
process.disconnect?.()
