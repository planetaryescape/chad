import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createServer } from "node:http"
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Agent from "clanka/Agent"
import * as Compaction from "clanka/Compaction"
import {
  Context,
  DateTime,
  Deferred,
  Duration,
  Effect,
  FileSystem,
  Fiber,
  Layer,
  Option,
  Redacted,
  Schedule,
  Schema,
  Stream,
} from "effect"
import { LanguageModel, Model, Prompt, Response } from "effect/ai"
import {
  Chat,
  ChatError,
  type ChatMessage,
  ChatTest,
  ChatThread,
} from "effect/chat"
import { FetchHttpClient } from "effect/http"
import { KeyValueStore } from "effect/persistence"
import { ChildProcessSpawner } from "effect/process"
import { expect, test } from "vitest"
import * as Activity from "../../src/Activity.ts"
import * as Plugin from "../../src/Plugin.ts"
import type * as PublicSession from "../../src/Session.ts"
import type { Chats } from "../../src/daemon/Chats.ts"
import { Chats as ChatsService } from "../../src/daemon/Chats.ts"
import type { Connection } from "../../src/Connections.ts"
import * as Format from "../../src/daemon/Format.ts"
import * as Connector from "../../src/cloud-connectors/Client.ts"
import { defaults } from "../../src/Timings.ts"
import * as Environment from "../../src/daemon/Environment.ts"
import * as Models from "../../src/daemon/Model.ts"
import * as Plugins from "../../src/daemon/Plugins.ts"
import * as CronJobs from "../../src/plugins/cron/Jobs.ts"
import * as Volume from "../../src/daemon/Volume.ts"
import * as Clanka from "../../src/executor/Clanka.ts"
import * as ActiveExecution from "../../src/executor/ActiveExecution.ts"
import * as LocalSessionLive from "../../src/executor/LocalSessionLive.ts"
import * as Native from "../../src/executor/Native.ts"
import * as Progress from "../../src/executor/Progress.ts"
import * as ReceiptFeedback from "../../src/executor/ReceiptFeedback.ts"
import * as Reset from "../../src/executor/Reset.ts"
import * as ResetControl from "../../src/executor/ResetControl.ts"
import * as W from "../../src/executor/Wire.ts"
import * as P from "../../src/executor/Protocol.ts"
import {
  TurnExecutor,
  TurnError,
  type Authority,
} from "../../src/executor/TurnExecutor.ts"

const finished = (text: string) =>
  Stream.make(
    Response.makePart("text-start", { id: "answer" }),
    Response.makePart("text-delta", { id: "answer", delta: text }),
    Response.makePart("text-end", { id: "answer" }),
    Response.makePart("finish", {
      reason: "stop",
      usage: new Response.Usage({
        inputTokens: { total: 3, uncached: 3, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      }),
    }),
  )
const snapshot = (patch: Partial<P.Snapshot> = {}): P.Snapshot => ({
  history: [],
  environment: null,
  system: null,
  prompt: "continue",
  promptHeld: false,
  resumed: false,
  committedThrough: -1,
  usage: {
    inputTokens: 0,
    outputTokens: 0,
    cacheRead: 0,
    cacheWrite: 0,
    contextTokens: 0,
  },
  ...patch,
})
const execution = (turn: string): P.ExecutionRef => ({
  sessionId: "restored-session",
  requestKey: `request/${turn}`,
  turnId: turn,
  attemptId: `attempt/${turn}`,
  machine: { machineId: "machine", incarnationId: "incarnation" },
})
const textOf = (prompt: Prompt.Prompt) => JSON.stringify(prompt.content)
const systemOf = (prompt: Prompt.Prompt) => {
  const system = prompt.content.find((message) => message.role === "system")
  if (system === undefined) throw new Error("native model has no system prompt")
  return system.content
}
const until = (ready: () => boolean) =>
  Effect.suspend(() => (ready() ? Effect.void : Effect.yieldNow)).pipe(
    Effect.repeat({
      while: () => !ready(),
      schedule: Schedule.spaced("5 millis"),
    }),
    Effect.timeout("10 seconds"),
  )

class PrivateStore extends Context.Service<
  PrivateStore,
  { readonly private: true }
>()("test/NativeRestoration/PrivateStore") {}

const fixture = Effect.fnUntraced(function* (
  directory: string,
  options: {
    readonly stream: (
      prompt: Prompt.Prompt,
    ) => Stream.Stream<Response.StreamPartEncoded>
    readonly chunks: () => Readonly<Record<string, string>>
    readonly persona: () => string
    readonly onSession?: (
      event: PublicSession.SessionEvent,
    ) => Effect.Effect<void>
    readonly beforeTurn?: (turn: PublicSession.Turn) => Effect.Effect<void>
    readonly afterTurn?: (ended: PublicSession.TurnEnded) => Effect.Effect<void>
    readonly taskState?: Parameters<typeof Native.layer>[1]["taskState"]
    readonly reads?: Parameters<typeof Native.layer>[1]["reads"]
    readonly beforeModel?: (
      messages: ReadonlyArray<ChatMessage.ChatMessage>,
    ) => void
    readonly beforeHooks?: (
      messages: ReadonlyArray<ChatMessage.ChatMessage>,
    ) => void
    readonly receipt?: boolean
  },
) {
  const settings = yield* Models.read(
    directory,
    Environment.read({
      CHAD_DATA: directory,
      CHAD_MODEL: "openai-compat/fixture",
    }),
  )
  const chatContext = yield* Layer.build(
    ChatTest.layer({ platform: "discord" }),
  )
  const chat = Context.get(chatContext, Chat.Chat)
  const platform = Context.get(chatContext, ChatTest.ChatTest)
  const thread = yield* platform.makeThread("direct")
  const message = yield* platform.userPosts(thread, {
    text: "original owner request",
    authorId: "owner",
  })
  if (message._tag !== "MessageCreated")
    return yield* Effect.die("fixture message was not created")
  const source = Connector.ChatSource.make({
    version: 1,
    connection: "discord",
    platform: "discord",
    threadId: thread.id,
    actorId: "owner",
    messageId: message.message.id,
    attachments: [],
  })
  const chats: Chats["Service"] = {
    get: () => Effect.succeed(chat),
    format: () => Effect.succeed(Format.of("discord")),
    ready: () => Effect.void,
    connected: Effect.void,
  }
  const connections = (): ReadonlyArray<Connection> => [
    { name: "discord", kind: "discord", owners: ["owner"] },
  ]
  const feedback = yield* ReceiptFeedback.make({
    chats,
    connections,
    retention: defaults.receiptRetention,
    deadline: defaults.receiptDeadline,
  })
  if (options.receipt) yield* feedback.received(source)
  const portViews: Array<{
    readonly name: string
    readonly cron: boolean
    readonly private: boolean
  }> = []
  const host = yield* Plugins.make({
    entries: ["kept", "removed", "cron"].map((name) => ({
      name,
      plugin: Plugin.make(
        name === "kept"
          ? Plugin.onSession(
              (event) => options.onSession?.(event) ?? Effect.void,
            )
          : Layer.empty,
        name === "kept"
          ? Plugin.beforeTurn((turn) =>
              platform.messages(thread).pipe(
                Effect.tap((messages) =>
                  Effect.sync(() => options.beforeHooks?.(messages)),
                ),
                Effect.andThen(options.beforeTurn?.(turn) ?? Effect.void),
              ),
            )
          : Layer.empty,
        name === "kept"
          ? Plugin.afterTurn(
              (ended) => options.afterTurn?.(ended) ?? Effect.void,
            )
          : Layer.empty,
        Layer.effectDiscard(
          Effect.gen(function* () {
            portViews.push({
              name,
              cron: Option.isSome(
                yield* Effect.serviceOption(CronJobs.Persistence),
              ),
              private: Option.isSome(yield* Effect.serviceOption(PrivateStore)),
            })
          }),
        ),
        Plugin.prompt(() => Effect.succeed(options.chunks()[name] ?? "")),
      ),
    })),
    owners: () => ["owner"],
    reserved: new Set(),
    timezone: () => "UTC",
    timings: defaults,
    stopping: () => undefined,
    notices: {
      raise: () => Effect.void,
      record: () => Effect.void,
      clear: () => Effect.void,
      arrived: () => Effect.void,
      problems: () => [],
      held: Effect.succeed([]),
      announce: () => Effect.undefined,
    },
    turns: () => ({
      start: () => Effect.die("fixture does not admit turns"),
      queue: () => Effect.die("fixture does not queue turns"),
      schedule: () => Effect.die("fixture does not schedule turns"),
      cancel: () => Effect.die("fixture does not cancel timers"),
      scheduled: () => Effect.succeed([]),
    }),
    scrubBuildError: (_settings, text) => Effect.succeed(text),
    persistence: {
      store: () =>
        Layer.mergeAll(
          KeyValueStore.layerMemory,
          Layer.succeed(PrivateStore, { private: true }),
          Layer.succeed(CronJobs.Persistence, {
            get: () => Effect.undefined,
            all: Effect.succeed([]),
            set: () => Effect.void,
            remove: () => Effect.void,
            assigned: () => Effect.succeed(true),
            target: () => "machine",
          }),
        ),
      activity: Activity.Activity.of({
        recent: () =>
          Effect.fail(new Activity.Unavailable({ reason: "unavailable" })),
      }),
    },
  }).pipe(Effect.provideService(Chat.Chat, chat))
  const model = yield* LanguageModel.make({
    generateText: () => Effect.die("fixture uses native streaming"),
    streamText: (input) =>
      Stream.unwrap(
        Effect.map(platform.messages(thread), (messages) => {
          options.beforeModel?.(messages)
          return options.stream(input.prompt)
        }),
      ),
  })
  const main = Layer.mergeAll(
    Layer.succeed(LanguageModel.LanguageModel, model),
    Layer.succeed(Model.ProviderName, "fixture"),
    Layer.succeed(Model.ModelName, "fixture"),
  )
  const models = Layer.succeed(Models.Models, {
    settings: () => settings,
    prepare: () =>
      Effect.succeed({
        generation: 0,
        layer: Layer.mergeAll(
          main,
          Agent.layerSubagentModel(main),
          Compaction.layerSummarizerModel(main),
        ),
      }),
    change: () => Effect.die("fixture does not change model"),
    title: () => Effect.die("fixture does not title"),
  })
  const opened: Array<Clanka.PreparedSession> = []
  const spawns: Array<string> = []
  const spawner = Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.map(ChildProcessSpawner.ChildProcessSpawner, (inner) =>
      ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          spawns.push(
            command._tag === "PipedCommand" ? "pipeline" : command.command,
          )
        }).pipe(Effect.andThen(inner.spawn(command))),
      ),
    ),
  )
  let reset: Reset.Handler | undefined
  const volume = Volume.make(directory, join(directory, "run/chad.sock"))
  const sources = new Map<string, typeof LocalSessionLive.TimerTarget.Type>()
  const native = LocalSessionLive.layer(
    {
      url: "http://127.0.0.1:1",
      machineId: "machine",
      token: Redacted.make("fixture-transport-token"),
    },
    {
      volume,
      timezone: () => "UTC",
      safe: false,
      persona: "",
      skills: [],
      workspaceEnabled: false,
      ...(options.taskState === undefined
        ? {}
        : { taskState: options.taskState }),
      ...(options.reads === undefined ? {} : { reads: options.reads }),
      runtime: () => ({ safe: false, persona: options.persona(), skills: [] }),
      progress: Progress.make({
        chat: () => chat,
        sources,
        takeReceipt: feedback.take,
        interval: Duration.zero,
        scrub: (_session, text) =>
          text.replaceAll("fixture-transport-token", "[redacted]"),
      }),
      turn: LocalSessionLive.prepareTurn({
        reads: options.reads ?? (() => chat),
        sources,
        timerStores: new Map(),
        reset: (...args) =>
          reset?.(...args) ??
          Effect.fail(new TurnError({ reason: "InvalidHistory" })),
      }),
    },
  ).pipe(
    Layer.provide([
      models,
      Layer.succeed(Plugins.Plugins, host),
      spawner,
      ActiveExecution.layer,
      Layer.succeed(ChatsService, chats),
    ]),
  )
  const observed = Layer.effect(
    Clanka.LocalSession,
    Effect.map(Clanka.LocalSession, (inner) =>
      Clanka.LocalSession.of({
        open: Effect.fnUntraced(function* (reference, state, authority) {
          const prepared = yield* inner.open(reference, state, authority)
          opened.push(prepared)
          return prepared
        }),
      }),
    ),
  ).pipe(Layer.provideMerge(native))
  const context = yield* Layer.build(
    Clanka.layer.pipe(Layer.provideMerge(observed)),
  )
  const control = Context.get(context, Native.SessionControl)
  const turns = Context.get(context, TurnExecutor)
  const run = Effect.fnUntraced(function* (
    id: string,
    state: P.Snapshot,
    sessionId = "restored-session",
  ) {
    const events: Array<P.Event> = []
    const authority: Authority = {
      beforeAction: Effect.void,
      controls: Effect.succeed({ controls: [], next: null }),
      acknowledge: () => Effect.void,
      checkpoint: (event) =>
        Effect.sync(() => {
          events.push(event)
        }),
    }
    const outcome = yield* turns.run(
      { ...execution(id), sessionId },
      { ...state, metadata: state.metadata ?? source },
      authority,
    )
    expect(yield* control.active(sessionId)).toBe(false)
    expect(yield* control.activeIds).not.toContain(sessionId)
    return { outcome, events }
  })
  return {
    run,
    chat,
    opened,
    spawns,
    message: message.message,
    thread,
    platform,
    control,
    portViews,
    host,
    source,
    volume,
    setReset: (handler: Reset.Handler) => {
      reset = handler
    },
  }
})

test("cloud turns acknowledge before model work, show redacted progress and remove status on completion or interruption", async () => {
  const directory = mkdtempSync(join(tmpdir(), "chad-native-progress-"))
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        for (const end of ["complete", "interrupt"]) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const modelStarted = yield* Deferred.make<void>()
              const release = yield* Deferred.make<void>()
              let calls = 0
              const acknowledged = (
                messages: ReadonlyArray<ChatMessage.ChatMessage>,
              ) =>
                expect(messages.some((message) => message.author.isSelf)).toBe(
                  true,
                )
              const native = yield* fixture(directory, {
                chunks: () => ({}),
                persona: () => "",
                beforeHooks: acknowledged,
                beforeModel: acknowledged,
                receipt: true,
                stream: () => {
                  if (++calls === 1)
                    return Stream.make(
                      Response.makePart("tool-call", {
                        id: "progress",
                        name: "execute",
                        providerExecuted: false,
                        params: {
                          script: 'console.log("fixture-transport-token")',
                        },
                      }),
                      Response.makePart("finish", {
                        reason: "tool-calls",
                        usage: new Response.Usage({
                          inputTokens: {
                            total: 3,
                            uncached: 3,
                            cacheRead: 0,
                            cacheWrite: 0,
                          },
                          outputTokens: { total: 1, text: 1, reasoning: 0 },
                        }),
                      }),
                    )
                  return Stream.fromEffect(
                    Effect.andThen(
                      Deferred.succeed(modelStarted, undefined),
                      Deferred.await(release),
                    ),
                  ).pipe(Stream.drain, Stream.concat(finished("done")))
                },
              })
              const receipt = (yield* native.platform.messages(
                native.thread,
              )).find((message) => message.author.isSelf)
              expect(receipt).toBeDefined()
              const running = yield* native
                .run(`progress-${end}`, snapshot())
                .pipe(Effect.forkScoped)
              yield* Deferred.await(modelStarted)
              const messages = yield* native.platform.messages(native.thread)
              const status = messages.find((message) => message.author.isSelf)
              expect(status).toBeDefined()
              expect(status?.id).toBe(receipt?.id)
              if (status === undefined)
                return yield* Effect.die("turn did not acknowledge the owner")
              yield* native.platform.click(status.id, "stop-turn")
              const edits = yield* native.platform.calls.pipe(
                Effect.repeat({
                  while: (calls) =>
                    !calls.some(
                      (call) =>
                        call.op === "edit" &&
                        call.markdown?.includes("[redacted]"),
                    ),
                  schedule: Schedule.spaced("5 millis"),
                }),
                Effect.timeout("10 seconds"),
              )
              expect(JSON.stringify(edits)).not.toContain(
                "fixture-transport-token",
              )
              if (end === "complete") {
                yield* Deferred.succeed(release, undefined)
                const result = yield* Fiber.join(running)
                expect(result.outcome).toMatchObject({ _tag: "Answered" })
              } else {
                yield* Fiber.interrupt(running)
              }
              expect(
                (yield* native.platform.messages(native.thread)).filter(
                  (message) => message.author.isSelf,
                ),
              ).toEqual([])
            }),
          )
        }
      }).pipe(
        Effect.scoped,
        Effect.provide([NodeServices.layer, FetchHttpClient.layer]),
      ),
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("the first turn of a thread started on a message is told what that message says", async () => {
  const directory = mkdtempSync(join(tmpdir(), "chad-native-opener-"))
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const prompts: Array<string> = []
        const native = yield* fixture(directory, {
          chunks: () => ({}),
          persona: () => "",
          stream: (prompt) => {
            prompts.push(textOf(prompt))
            return finished("done")
          },
        })
        const channel = yield* native.platform.makeThread("channel")
        const alert = yield* native.chat.post(channel, {
          markdown: "spotify.albums failed at grant",
        })
        const thread = yield* native.chat.startThread(channel, alert.id)
        const question = yield* native.platform.userPosts(thread, {
          text: "summary?",
          authorId: "owner",
        })
        if (question._tag !== "MessageCreated")
          return yield* Effect.die("fixture question was not created")
        yield* native.run(
          "opener",
          snapshot({
            prompt: "summary?",
            metadata: {
              ...native.source,
              threadId: thread.id,
              messageId: question.message.id,
            },
          }),
        )
        expect(prompts[0]).toContain("spotify.albums failed at grant")
      }).pipe(
        Effect.scoped,
        Effect.provide([NodeServices.layer, FetchHttpClient.layer]),
      ),
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("native initial context uses bound cloud reads for attachments and openers without a local read fallback", async () => {
  const directory = mkdtempSync(join(tmpdir(), "chad-native-cloud-reads-"))
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const prompts: Array<string> = []
        const content = new Uint8Array([0, 255, 17, 128, 3])
        const origins: Array<{ kind: string; text: string | undefined }> = []
        let denied = false
        const native = yield* fixture(directory, {
          chunks: () => ({}),
          persona: () => "",
          beforeTurn: (turn) =>
            Effect.sync(() => {
              origins.push({
                kind: turn.session.kind,
                text:
                  turn.origin._tag === "Message"
                    ? turn.origin.message.text
                    : undefined,
              })
            }),
          stream: (prompt) => {
            prompts.push(textOf(prompt))
            return finished("done")
          },
          reads: (reference, source, beforeAction) => {
            expect(reference.machine.machineId).toBe("machine")
            expect(source.connection).toBe("discord")
            const message = {
              id: "incoming",
              thread: ChatThread.make(source.platform, source.threadId),
              author: { id: source.actorId, isBot: false, isSelf: false },
              text: "cloud attachment message",
              mentions: [],
              attachments: [{ id: "message/file", name: "cloud.bin" }],
              timestamp: DateTime.makeUnsafe(1234),
              raw: {},
            }
            return {
              fetchMessage: (_thread, messageId) =>
                beforeAction.pipe(
                  Effect.orDie,
                  Effect.andThen(() =>
                    denied
                      ? Effect.fail(
                          new ChatError.ChatError({
                            platform: "discord",
                            op: "fetchMessage",
                            reason: new ChatError.Forbidden({}),
                          }),
                        )
                      : Effect.succeed({ ...message, id: messageId }),
                  ),
                ),
              download: () => Stream.succeed(content),
              opener: () =>
                Effect.succeedSome({
                  ...message,
                  id: "cloud-opener",
                  text: "opener from communication worker",
                }),
              getThread: (thread) =>
                Effect.succeed({ thread, kind: "thread", raw: {} }),
              history: () => Stream.die("unused history"),
            }
          },
        })
        const metadata = { ...native.source, attachments: ["message/file"] }
        yield* native.run("cloud-context", snapshot({ metadata }))
        expect(prompts[0]).toContain("opener from communication worker")
        expect(prompts[0]).toContain("cloud.bin")
        expect(origins).toEqual([
          { kind: "thread", text: "cloud attachment message" },
        ])
        const fs = yield* FileSystem.FileSystem
        const stored = yield* fs.readFile(
          join(
            native.volume.sessions,
            "restored-session",
            "inbox",
            `${native.source.messageId}-cloud.bin`,
          ),
        )
        expect([...stored]).toEqual([...content])
        denied = true
        expect(
          yield* Effect.result(
            native.run(
              "denied-cloud-context",
              snapshot({ metadata }),
              "denied-session",
            ),
          ),
        ).toMatchObject({ _tag: "Failure", failure: { reason: "Unavailable" } })
        expect(prompts).toHaveLength(1)
      }).pipe(
        Effect.scoped,
        Effect.provide([NodeServices.layer, FetchHttpClient.layer]),
      ),
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("actual native restoration keeps matching frozen context, regenerates changed context, and preserves imported uncertainty and high-water marks", async () => {
  const directory = mkdtempSync(join(tmpdir(), "chad-native-restored-"))
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const prompts: Array<Prompt.Prompt> = []
        let chunks: Readonly<Record<string, string>> = {
          kept: "old kept chunk",
          removed: "old removed chunk",
        }
        let persona = ""
        const native = yield* fixture(directory, {
          chunks: () => chunks,
          persona: () => persona,
          stream: (prompt) => {
            prompts.push(prompt)
            return finished("answer")
          },
        })
        const seed = yield* native.run("seed", snapshot())
        expect(native.portViews).toHaveLength(3)
        expect(native.portViews).toEqual(
          expect.arrayContaining([
            { name: "kept", cron: false, private: false },
            { name: "removed", cron: false, private: false },
            { name: "cron", cron: true, private: false },
          ]),
        )
        const saved = seed.events
          .filter((event) => event._tag === "NativeState")
          .at(-1)
        if (saved === undefined)
          return yield* Effect.die("native context was not persisted")
        const base = systemOf(prompts[0]!)
        const frozen =
          base +
          "\n## kept\n\nold kept chunk\n\n## removed\n\nold removed chunk\n"
        const imported = {
          ...(yield* Schema.decodeUnknownEffect(
            Schema.Record(Schema.String, Schema.Json),
          )(saved.value)),
          sourceSessionId: "source-original",
          thread: ChatThread.toString(native.thread),
          createdAt: 123,
          endedAt: null,
          chunks,
          generation: 7,
          lastMessageId: native.message.id + "z",
          lastMessageAt: DateTime.toEpochMillis(native.message.timestamp),
          tasks: [{ id: "bash_999", kind: "bash" }],
          taskRevision: 17,
          producerIncarnation: "previous-incarnation",
          unknownNativeAttribute: { original: true },
        }
        chunks = { kept: "updated kept chunk", removed: "" }
        yield* native.control.invalidate("restored-session")
        const history = yield* Schema.encodeEffect(
          Schema.Array(Schema.toCodecJson(Prompt.Message)),
        )([
          Prompt.userMessage({
            content: [Prompt.textPart({ text: "imported history" })],
          }),
        ])
        const restored = yield* native.run(
          "restored",
          snapshot({ history, system: frozen, nativeState: imported }),
        )
        expect(systemOf(prompts[1]!)).toBe(frozen)
        expect(textOf(prompts[1]!)).toContain("updated kept chunk")
        expect(textOf(prompts[1]!)).toContain("no longer applies")
        expect(textOf(prompts[1]!)).toContain("environment-update")
        expect(native.opened[1]?.stateDraft?.()).toMatchObject({
          tasks: [{ id: "bash_999", kind: "bash" }],
          taskRevision: 17,
          producerIncarnation: "incarnation",
        })
        const context = restored.events
          .filter((event) => event._tag === "NativeState")
          .at(-1)
        if (context === undefined)
          return yield* Effect.die("restored native context was not persisted")
        expect(context.value).toMatchObject({
          sourceSessionId: "source-original",
          createdAt: 123,
          endedAt: null,
          generation: 8,
          chunks: { kept: "updated kept chunk" },
          lastMessageId: native.message.id + "z",
          lastMessageAt: DateTime.toEpochMillis(native.message.timestamp),
          tasks: [{ id: "bash_999", kind: "bash" }],
          unknownNativeAttribute: { original: true },
        })
        persona = "new applied persona"
        yield* native.run(
          "changed",
          snapshot({ history, system: frozen, nativeState: imported }),
        )
        expect(systemOf(prompts[2]!)).not.toBe(frozen)
        expect(systemOf(prompts[2]!)).toContain("new applied persona")
        yield* native.run(
          "task-only",
          snapshot({
            nativeState: {
              tasks: [{ id: "uncertain_bash", kind: "bash" }],
              taskRevision: 23,
              producerIncarnation: "previous-incarnation",
            },
          }),
          "task-only-session",
        )
        expect(native.opened.at(-1)?.stateDraft?.()).toMatchObject({
          tasks: [{ id: "uncertain_bash", kind: "bash" }],
          taskRevision: 23,
          producerIncarnation: "incarnation",
        })
        expect(native.opened.at(-1)?.publicTurn?.session.id).toBe(
          "task-only-session",
        )
        expect(native.spawns).toEqual([])
        expect(existsSync(join(directory, "db/chad.db"))).toBe(false)
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer),
        ),
      ),
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("a real background bash remains session-scoped and its completion reaches the next native agent exactly once", async () => {
  const directory = mkdtempSync(join(tmpdir(), "chad-native-background-"))
  const writes: Array<typeof W.TaskStateInput.Type> = []
  let attempts = 0
  const server = createServer(async (request, response) => {
    const chunks: Array<Buffer> = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    expect(request.method).toBe("POST")
    expect(request.url).toBe("/api/execution/tasks")
    const input = Schema.decodeUnknownSync(W.TaskStateInput)(
      JSON.parse(Buffer.concat(chunks).toString()),
    )
    if (++attempts === 1) {
      response.writeHead(503)
      response.end()
      return
    }
    writes.push(input)
    response.writeHead(200, { "content-type": "application/json" })
    response.end(
      JSON.stringify({ applied: true, taskRevision: input.taskRevision }),
    )
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (address === null || typeof address === "string")
    throw new Error("task state server did not bind")
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const prompts: Array<Prompt.Prompt> = []
        const hookStarted = yield* Deferred.make<void>()
        const releaseHook = yield* Deferred.make<void>()
        const ordering: Array<string> = []
        const resetEvents: Array<PublicSession.SessionEvent> = []
        let calls = 0
        const script =
          "const fs=require('node:fs');const w=fs.watch('.',(_,f)=>{if(String(f)==='release'){console.log('completed');w.close()}});fs.writeFileSync('started',String(process.pid))"
        const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`
        const taskState = yield* W.taskState({
          url: `http://127.0.0.1:${address.port}`,
          machineId: "machine",
          token: Redacted.make("fixture-transport-token"),
        })
        const native = yield* fixture(directory, {
          taskState,
          chunks: () => ({}),
          persona: () => "",
          beforeTurn: (turn) =>
            Effect.sync(() => {
              ordering.push(`before/${turn.id}`)
            }),
          onSession: Effect.fnUntraced(function* (event) {
            resetEvents.push(event)
            ordering.push("hook-start")
            yield* Deferred.succeed(hookStarted, undefined)
            yield* Deferred.await(releaseHook)
            ordering.push("hook-end")
          }),
          stream: (prompt) => {
            prompts.push(prompt)
            if (++calls !== 1 && calls !== 5) return finished("answer")
            return Stream.make(
              Response.makePart("tool-call", {
                id: "background",
                name: "execute",
                providerExecuted: false,
                params: {
                  script: `const task = await bash({description:"fixture task",command:${JSON.stringify(command)},background:true});console.log(task.id)`,
                },
              }),
              Response.makePart("finish", {
                reason: "tool-calls",
                usage: new Response.Usage({
                  inputTokens: {
                    total: 3,
                    uncached: 3,
                    cacheRead: 0,
                    cacheWrite: 0,
                  },
                  outputTokens: { total: 1, text: 1, reasoning: 0 },
                }),
              }),
            )
          },
        })
        const background = yield* native.run(
          "background",
          snapshot({
            nativeState: {
              tasks: [],
              taskRevision: 17,
              producerIncarnation: "previous-incarnation",
            },
          }),
        )
        const first = native.opened[0]
        if (first?.stateDraft === undefined)
          return yield* Effect.die("native draft was not exposed")
        const task = first.stateDraft().tasks[0]
        if (task === undefined)
          return yield* Effect.die("native background task was not retained")
        const session = first.publicTurn?.session.directory
        if (session === undefined)
          return yield* Effect.die("native session directory was not exposed")
        yield* until(() => existsSync(join(session, "started")))
        yield* until(() => writes.some((write) => write.tasks.length === 1))
        const started = writes.find((write) => write.tasks.length === 1)
        if (started === undefined)
          return yield* Effect.die("native task start was not persisted")
        expect(started).toMatchObject({
          identity: execution("background").machine,
          sessionId: "restored-session",
          taskRevision: 18,
          tasks: [task],
        })
        expect(attempts).toBeGreaterThanOrEqual(2)
        yield* fs.writeFileString(join(session, "release"), "go")
        yield* until(() => first.stateDraft?.().tasks.length === 0)
        yield* until(() =>
          writes.some(
            (write) =>
              write.taskRevision > started.taskRevision &&
              write.tasks.length === 0,
          ),
        )
        expect(native.opened).toHaveLength(1)
        expect(first.stateDraft().taskRevision).toBe(19)
        expect(first.stateDraft().producerIncarnation).toBe("incarnation")
        const stale = background.events
          .filter((event) => event._tag === "NativeState")
          .at(-1)
        if (stale === undefined)
          return yield* Effect.die("native task checkpoint was not persisted")
        yield* native.run(
          "after-background",
          snapshot({ nativeState: stale.value }),
        )
        const second = native.opened[1]
        expect(second?.stateDraft?.().tasks).toEqual([])
        expect(second?.stateDraft?.().taskRevision).toBe(19)
        expect(JSON.stringify(second?.prefix)).toContain(
          `task id=\\"${task.id}\\"`,
        )
        yield* native.run("after-notice", snapshot())
        expect(JSON.stringify(native.opened[2]?.prefix)).not.toContain(
          `task id=\\"${task.id}\\"`,
        )
        yield* fs.remove(join(session, "started"))
        yield* fs.remove(join(session, "release"))
        yield* native.run("idle-background", snapshot())
        yield* until(() => existsSync(join(session, "started")))
        const pid = Number(yield* fs.readFileString(join(session, "started")))
        const alive = () => {
          try {
            process.kill(pid, 0)
            return true
          } catch {
            return false
          }
        }
        expect(alive()).toBe(true)
        const marker = {
          previousSessionId: "restored-session",
          operationId: "reset-operation",
        }
        let claims = 0
        const cleanup: Array<string> = []
        const control: Native.SessionControl["Service"] = {
          active: native.control.active,
          activeIds: native.control.activeIds,
          invalidate: (id) =>
            Effect.sync(() => {
              cleanup.push(id)
            }).pipe(Effect.andThen(native.control.invalidate(id))),
        }
        const resetClient: ResetControl.Client = {
          list: () => Effect.succeed({ items: [], next: null }),
          peek: (input) =>
            Effect.sync(() =>
              W.ResetPeek.make({
                claimed: false,
                next: input.cursor === undefined ? "restored-session" : null,
                entries:
                  input.cursor === undefined
                    ? [{ ...marker, sessionId: "next-session", claimed: false }]
                    : [
                        {
                          sessionId: "restored-session",
                          previousSessionId: "older-session",
                          operationId: "older-reset",
                          claimed: false,
                        },
                      ],
              }),
            ),
          claim: (input) =>
            Effect.sync(() => {
              expect(input).toMatchObject({
                sessionId: "next-session",
                operationId: marker.operationId,
              })
              expect(cleanup).toContain("older-session")
              if (input.cursor === undefined) {
                const claimed = ++claims === 1
                ordering.push("claim")
                return {
                  claimed,
                  next: "restored-session",
                  entries: [{ ...marker, sessionId: "next-session", claimed }],
                }
              }
              expect(input.cursor).toBe("restored-session")
              ordering.push("page")
              return {
                claimed: claims === 1,
                next: null,
                entries: [
                  {
                    sessionId: "restored-session",
                    previousSessionId: "older-session",
                    operationId: "older-reset",
                    claimed: claims === 1,
                  },
                ],
              }
            }),
        }
        const inspect = ResetControl.inspect({
          client: resetClient,
          sessionControl: control,
        })
        const bridge = yield* Reset.make({
          workspaceId: "workspace",
          sessionsDirectory: native.volume.sessions,
          sessionControl: control,
          plugins: native.host,
          beforeClaim: inspect,
          claimReset: resetClient.claim,
        })
        native.setReset(bridge)
        ordering.length = 0
        const next = yield* native
          .run(
            "after-reset",
            snapshot({
              reset: marker,
              startedAt: 9876,
            }),
            "next-session",
          )
          .pipe(Effect.forkScoped)
        yield* Deferred.await(hookStarted)
        yield* until(() => !alive())
        expect(ordering).toEqual(["claim", "page", "hook-start"])
        yield* Deferred.succeed(releaseHook, undefined)
        yield* Fiber.join(next)
        expect(ordering).toEqual([
          "claim",
          "page",
          "hook-start",
          "hook-end",
          "hook-start",
          "hook-end",
          "before/after-reset",
        ])
        const prepared = native.opened.at(-1)
        const nextSession = prepared?.publicTurn?.session
        if (nextSession === undefined || prepared?.publicTurn === undefined)
          return yield* Effect.die("native reset did not prepare the successor")
        expect(DateTime.toEpochMillis(prepared.publicTurn.startedAt)).toBe(9876)
        expect(resetEvents).toMatchObject([
          {
            _tag: "Reset",
            previous: { id: "older-session" },
            session: { id: "restored-session", directory: session },
          },
          {
            _tag: "Reset",
            previous: { id: "restored-session", directory: session },
            session: { id: "next-session", directory: nextSession.directory },
          },
        ])
        const spawnCount = native.spawns.length
        yield* bridge(nextSession, marker, native.source)
        expect(claims).toBe(2)
        expect(resetEvents).toHaveLength(2)
        expect(cleanup).toEqual([
          "restored-session",
          "older-session",
          "restored-session",
          "restored-session",
          "older-session",
          "restored-session",
          "older-session",
          "restored-session",
          "restored-session",
          "older-session",
        ])
        expect(native.spawns).toHaveLength(spawnCount)
        expect(native.opened.at(-1)?.stateDraft?.().tasks).toEqual([])
        expect(native.spawns.length).toBeGreaterThan(0)
        expect(existsSync(join(directory, "db/chad.db"))).toBe(false)
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer),
        ),
      ),
    )
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    )
    rmSync(directory, { recursive: true, force: true })
  }
})

test("the reset inbox defers claims while a real foreground turn is active and queues reset hooks after its pending afterTurn without starting a successor", async () => {
  const directory = mkdtempSync(join(tmpdir(), "chad-native-active-reset-"))
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const modelStarted = yield* Deferred.make<void>()
        const releaseModel = yield* Deferred.make<void>()
        const afterStarted = yield* Deferred.make<void>()
        const releaseAfter = yield* Deferred.make<void>()
        const resetQueued = yield* Deferred.make<void>()
        const ordering: Array<string> = []
        const resets: Array<PublicSession.SessionEvent> = []
        let modelCalls = 0
        const native = yield* fixture(directory, {
          chunks: () => ({}),
          persona: () => "",
          beforeTurn: (turn) =>
            Effect.sync(() => {
              if (turn.id === "successor") ordering.push("before-successor")
            }),
          afterTurn: Effect.fnUntraced(function* (ended) {
            if (ended.turn.id !== "foreground") return
            ordering.push("after-start")
            yield* Deferred.succeed(afterStarted, undefined)
            yield* Deferred.await(releaseAfter)
            ordering.push("after-end")
          }),
          onSession: (event) =>
            Effect.sync(() => {
              resets.push(event)
              ordering.push("reset")
            }),
          stream: () => {
            if (++modelCalls > 1) return finished("successor answer")
            return Stream.unwrap(
              Deferred.succeed(modelStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseModel)),
                Effect.as(finished("foreground answer")),
              ),
            )
          },
        })
        const marker = {
          previousSessionId: "restored-session",
          operationId: "active-reset",
        }
        const item = W.ResetItem.make({
          session: {
            sessionId: "next-session",
            machineId: "machine",
            threadId: "canonical-thread",
            revision: 1,
            ended: false,
            successorId: null,
          },
          reset: marker,
          kind: "direct",
          target: {
            workspaceId: "workspace",
            connectionId: "discord",
            threadId: native.source.threadId,
            actorId: "owner",
          },
        })
        let pending = true
        let claims = 0
        const resetClient: ResetControl.Client = {
          list: () =>
            Effect.succeed({ items: pending ? [item] : [], next: null }),
          peek: () =>
            Effect.succeed(
              W.ResetPeek.make({
                claimed: false,
                next: null,
                entries: [
                  {
                    ...marker,
                    sessionId: item.session.sessionId,
                    claimed: false,
                  },
                ],
              }),
            ),
          claim: () =>
            Effect.sync(() => {
              const claimed = pending
              pending = false
              claims++
              return {
                claimed,
                next: null,
                entries: [
                  { ...marker, sessionId: item.session.sessionId, claimed },
                ],
              }
            }),
        }
        const inspect = ResetControl.inspect({
          client: resetClient,
          sessionControl: native.control,
        })
        const reset = yield* Reset.make({
          workspaceId: "workspace",
          sessionsDirectory: native.volume.sessions,
          sessionControl: native.control,
          plugins: {
            ...native.host,
            onSession: (event) =>
              native.host
                .onSession(event)
                .pipe(
                  Effect.tap(() => Deferred.succeed(resetQueued, undefined)),
                ),
          },
          beforeClaim: inspect,
          claimReset: resetClient.claim,
        })
        native.setReset(reset)
        const poll = ResetControl.make({
          client: resetClient,
          inspect,
          reset,
          resolve: (pending) =>
            Effect.succeed({
              session: {
                id: pending.session.sessionId,
                thread: native.thread,
                kind: "direct",
                directory: join(
                  native.volume.sessions,
                  pending.session.sessionId,
                ),
              },
              source: native.source,
            }),
        })
        const foreground = yield* native
          .run("foreground", snapshot())
          .pipe(Effect.forkScoped)
        yield* Deferred.await(modelStarted)
        expect(yield* native.control.active("restored-session")).toBe(true)
        expect(yield* native.control.activeIds).toEqual(["restored-session"])
        yield* poll.pass()
        expect(yield* native.control.active("restored-session")).toBe(true)
        expect(claims).toBe(0)
        expect(resets).toEqual([])
        yield* Deferred.succeed(releaseModel, undefined)
        yield* Deferred.await(afterStarted)
        yield* Fiber.join(foreground)
        expect(yield* native.control.activeIds).toEqual([])
        const idle = yield* poll.pass().pipe(Effect.forkScoped)
        yield* Deferred.await(resetQueued)
        expect(claims).toBe(1)
        expect(ordering).toEqual(["after-start"])
        expect(native.opened).toHaveLength(1)
        yield* Deferred.succeed(releaseAfter, undefined)
        yield* Fiber.join(idle)
        expect(ordering).toEqual(["after-start", "after-end", "reset"])
        expect(native.opened).toHaveLength(1)
        yield* native.run(
          "successor",
          snapshot({ reset: marker }),
          "next-session",
        )
        expect(ordering).toEqual([
          "after-start",
          "after-end",
          "reset",
          "before-successor",
        ])
        expect(resets).toHaveLength(1)
        expect(native.spawns).toEqual([])
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer),
        ),
      ),
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
