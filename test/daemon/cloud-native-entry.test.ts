import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Agent from "clanka/Agent"
import * as Compaction from "clanka/Compaction"
import {
  Context,
  Config,
  DateTime,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Redacted,
  Schedule,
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
import { Chat, ChatError, ChatHandler, ChatTest } from "effect/chat"
import { KeyValueStore } from "effect/persistence"
import { FetchHttpClient } from "effect/http"
import { expect, test } from "vitest"
import * as Clanka from "../../src/executor/Clanka.ts"
import * as LocalSessionLive from "../../src/executor/LocalSessionLive.ts"
import * as P from "../../src/executor/Protocol.ts"
import { TurnExecutor } from "../../src/executor/TurnExecutor.ts"
import * as Environment from "../../src/daemon/Environment.ts"
import * as Models from "../../src/daemon/Model.ts"
import * as Volume from "../../src/daemon/Volume.ts"
import * as Format from "../../src/daemon/Format.ts"
import * as Connector from "../../src/cloud-connectors/Client.ts"
import * as Ingress from "../../src/cloud-connectors/Ingress.ts"
import * as Daemon from "../../src/executor/Daemon.ts"
import * as ReceiptFeedback from "../../src/executor/ReceiptFeedback.ts"
import * as Messages from "../../src/Messages.ts"
import * as Plugin from "../../src/Plugin.ts"
import * as Session from "../../src/Session.ts"
import * as Plugins from "../../src/daemon/Plugins.ts"
import * as PluginSettings from "../../src/daemon/PluginSettings.ts"
import * as Security from "../../src/executor/Security.ts"
import * as Secrets from "../../src/Secrets.ts"
import * as Once from "../../src/daemon/Once.ts"
import * as Activity from "../../src/Activity.ts"
import { defaults } from "../../src/Timings.ts"
import * as Attachments from "../../src/daemon/Attachments.ts"
import type { Chats } from "../../src/daemon/Chats.ts"
import { Chats as ChatsService } from "../../src/daemon/Chats.ts"

test("the native cloud entry prepares the real local executor and Clanka with an injected model, restores history, and never opens SQLite", async () => {
  const directory = mkdtempSync(join(tmpdir(), "chad-native-entry-"))
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const volume = Volume.make(directory, join(directory, "run/chad.sock"))
        const fs = yield* FileSystem.FileSystem
        const settings = yield* Models.read(
          directory,
          Environment.read({
            CHAD_DATA: directory,
            CHAD_MODEL: "openai-compat/fixture",
          }),
        )
        const redaction = Once.make(defaults.onceWait)
        const ended = yield* Deferred.make<Session.TurnEnded>()
        const steerReady = yield* Deferred.make<void>()
        const chatContext = yield* Layer.build(
          ChatTest.layer({ platform: "discord" }),
        )
        const fakeChat = Context.get(chatContext, ChatTest.ChatTest)
        const chat = Context.get(chatContext, Chat.Chat)
        const thread = yield* fakeChat.makeThread("direct")
        const initial = yield* fakeChat.userPosts(thread, {
          text: "new cloud prompt",
          authorId: "owner",
          files: [
            {
              name: "initial.png",
              contentType: "image/png",
              content: new Uint8Array([1, 2, 3]),
            },
          ],
        })
        const steering = yield* fakeChat.userPosts(thread, {
          text: "steering prompt",
          authorId: "owner",
          files: [
            {
              name: "steer.png",
              contentType: "image/png",
              content: new Uint8Array([4, 5, 6]),
            },
            {
              name: "not-admitted.png",
              contentType: "image/png",
              content: new Uint8Array([7, 8, 9]),
            },
          ],
        })
        if (
          initial._tag !== "MessageCreated" ||
          steering._tag !== "MessageCreated"
        ) {
          return yield* Effect.die("the chat fixture must create messages")
        }
        const chats: Chats["Service"] = {
          get: () => Effect.succeed(chat),
          format: () => Effect.succeed(Format.of("discord")),
          ready: () => Effect.void,
          connected: Effect.void,
        }
        const source = Connector.ChatSource.make({
          version: 1,
          connection: "discord",
          platform: "discord",
          threadId: thread.id,
          actorId: "owner",
          messageId: initial.message.id,
          attachments: initial.message.attachments.map(
            (attachment) => attachment.id,
          ),
        })
        const steerSource = Connector.ChatSource.make({
          version: 1,
          connection: "discord",
          platform: "discord",
          threadId: thread.id,
          actorId: "owner",
          messageId: steering.message.id,
          attachments: steering.message.attachments
            .slice(0, 1)
            .map((attachment) => attachment.id),
        })
        const tools = Toolkit.make(
          Tool.make("nativeRecall", {
            description:
              "Reads the native fixture store and current logical turn.",
            parameters: Tool.EmptyParams,
            success: Schema.String,
            dependencies: [Session.CurrentSession],
          }),
        )
        const plugin = Plugin.make(
          Plugin.toolkit(tools).pipe(
            Layer.provide(
              tools.toLayer(
                Effect.gen(function* () {
                  const { store } = yield* Plugin.PluginContext
                  expect(yield* Config.String("provider")).toBe(
                    "provider-fixture-value",
                  )
                  expect(yield* Config.String("plugin")).toBe(
                    "plugin-store-fixture-value",
                  )
                  yield* store
                    .set("record", "persisted-plugin-value")
                    .pipe(Effect.orDie)
                  return tools.of({
                    nativeRecall: Effect.fnUntraced(function* () {
                      const current = yield* Session.CurrentSession
                      const turn = yield* current.turn
                      if (Option.isNone(turn))
                        return yield* Effect.die("no active plugin turn")
                      const value = yield* store
                        .get("record")
                        .pipe(Effect.orDie)
                      redaction.hide(
                        current.session.id,
                        "dynamic",
                        "dynamic-plugin-secret",
                      )
                      return `${turn.value.id} ${value} dynamic-plugin-secret`
                    }),
                  })
                }),
              ),
            ),
          ),
          Plugin.prompt(() => Effect.succeed("native plugin chunk")),
          Plugin.beforeTurn(() => Effect.succeed("native plugin context")),
          Plugin.afterTurn((event) =>
            Deferred.succeed(ended, event).pipe(Effect.asVoid),
          ),
        )
        const transportKeys = [
          "CHAD_CLOUD_MACHINE_TOKEN",
          "CHAD_CLOUD_OWNER_TOKEN",
          "CHAD_OWNER_TOKEN",
          "OWNER_API_TOKEN",
          "CHAD_TODOS_AUTHORIZATION",
        ]
        for (const key of [...transportKeys, "FIXTURE_PLUGIN_KEY"]) {
          yield* Secrets.change(volume.data, (store) =>
            Secrets.save(
              store,
              key,
              key === "FIXTURE_PLUGIN_KEY"
                ? "plugin-store-fixture-value"
                : `${key}-stored-fixture-secret`,
              undefined,
              new Date(0),
            ),
          )
        }
        const host = yield* Plugins.make({
          entries: [
            {
              name: "fixture",
              plugin,
              settings: {
                provider: "${OPENAI_API_KEY}",
                plugin: "${FIXTURE_PLUGIN_KEY}",
              },
            },
            {
              name: "credential-control",
              plugin: Plugin.make(Layer.effectDiscard(Config.String("token"))),
              settings: { token: "${FIXTURE_PLUGIN_KEY}" },
            },
            ...transportKeys.map((key, index) => ({
              name: `transport-${index}`,
              plugin: Plugin.make(Layer.effectDiscard(Config.String("token"))),
              settings: { token: `\${${key}}` },
            })),
          ],
          owners: () => ["discord:owner"],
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
            start: () => Effect.die("no plugin-started turns in this fixture"),
            queue: () => Effect.die("no queued turns in this fixture"),
            schedule: () => Effect.die("no timers in this fixture"),
            cancel: () => Effect.die("no timers in this fixture"),
            scheduled: () => Effect.die("no timers in this fixture"),
          }),
          scrubBuildError: (_, error) => Effect.succeed(error),
          lookup: Security.nativeLookup(
            PluginSettings.lookup(
              volume.data,
              Security.nativeEnvironment({
                ...Object.fromEntries(
                  transportKeys.map((key) => [key, `${key}-fixture-secret`]),
                ),
                OPENAI_API_KEY: "provider-fixture-value",
                FIXTURE_PLUGIN_KEY: "plugin-fixture-value",
              }),
              fs,
            ),
          ),
          persistence: {
            store: () => KeyValueStore.layerMemory,
            activity: {
              recent: () =>
                Effect.fail(
                  new Activity.Unavailable({ reason: "unavailable" }),
                ),
            },
          },
        }).pipe(Effect.provide(Chat.layer))
        let calls = 0
        const model = yield* LanguageModel.make({
          generateText: () => Effect.die("only streaming is used"),
          streamText: (options) => {
            calls++
            const prompt = JSON.stringify(options.prompt.content)
            expect(prompt).toContain("already persisted")
            expect(prompt).toContain("new cloud prompt")
            expect(prompt).toContain("frozen cloud system")
            expect(prompt).toContain("native plugin chunk")
            expect(prompt).toContain("native plugin context")
            const images = options.prompt.content.flatMap((message) =>
              message.role === "user"
                ? message.content.filter((part) => part.type === "file")
                : [],
            )
            expect(images.map((part) => part.fileName)).toEqual(["initial.png"])
            if (calls === 1)
              return Stream.unwrap(
                Effect.as(
                  Deferred.await(steerReady),
                  Stream.make(
                    Response.makePart("tool-call", {
                      id: "native-call",
                      name: "execute",
                      params: { script: "console.log(await nativeRecall({}))" },
                      providerExecuted: false,
                    }),
                    Response.makePart("finish", {
                      reason: "tool-calls",
                      usage: new Response.Usage({
                        inputTokens: {
                          total: 3,
                          uncached: 2,
                          cacheRead: 1,
                          cacheWrite: 0,
                        },
                        outputTokens: { total: 2, text: 2, reasoning: 0 },
                      }),
                    }),
                  ),
                ),
              )
            expect(prompt).toContain("logical-turn persisted-plugin-value")
            expect(prompt).not.toContain("dynamic-plugin-secret")
            expect(prompt).toContain("steering prompt")
            expect(prompt).toContain("steer.png")
            expect(prompt).not.toContain("not-admitted.png")
            return Stream.make(
              Response.makePart("text-start", { id: "answer" }),
              Response.makePart("text-delta", {
                id: "answer",
                delta: "answer fixture-machine-secret",
              }),
              Response.makePart("text-end", { id: "answer" }),
              Response.makePart("finish", {
                reason: "stop",
                usage: new Response.Usage({
                  inputTokens: {
                    total: 3,
                    uncached: 2,
                    cacheRead: 1,
                    cacheWrite: 0,
                  },
                  outputTokens: { total: 2, text: 2, reasoning: 0 },
                }),
              }),
            )
          },
        })
        yield* host.ready
        expect(host.active("fixture")).toBe(true)
        expect(host.active("credential-control")).toBe(true)
        for (let index = 0; index < transportKeys.length; index++)
          expect(host.active(`transport-${index}`)).toBe(false)
        for (const key of transportKeys)
          expect(JSON.stringify(host.skipped())).not.toContain(
            `${key}-stored-fixture-secret`,
          )
        const modelLayer = Layer.mergeAll(
          Layer.succeed(LanguageModel.LanguageModel, model),
          Layer.succeed(Model.ProviderName, "fixture"),
          Layer.succeed(Model.ModelName, "fixture"),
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
          change: () => Effect.die("no settings changes in this scenario"),
          title: () => Effect.die("no title generation in this scenario"),
        })
        const native = LocalSessionLive.layer(
          {
            url: "http://127.0.0.1:1",
            machineId: "fixture-machine",
            token: Redacted.make("fixture-machine-secret"),
          },
          {
            volume,
            timezone: () => "UTC",
            skills: [],
            persona: "",
            safe: false,
            workspaceEnabled: false,
            redaction,
            steer: (execution, text, metadata, directory, beforeAction) =>
              Daemon.readSteer(
                (source) => ({
                  ...chat,
                  fetchMessage: (thread, id) =>
                    beforeAction.pipe(
                      Effect.orDie,
                      Effect.andThen(() => {
                        expect(execution.attemptId).toBe("attempt")
                        expect(source.messageId).toBe(steering.message.id)
                        return chat.fetchMessage(thread, id)
                      }),
                    ),
                  download: () => Stream.succeed(new Uint8Array([40, 50, 60])),
                }),
                directory,
                text,
                metadata,
              ).pipe(
                Effect.tap(() => Deferred.succeed(steerReady, undefined)),
                Effect.provideService(FileSystem.FileSystem, fs),
              ),
            turn: (execution, snapshot, directory) =>
              Effect.succeed({
                id: execution.turnId,
                session: {
                  id: execution.sessionId,
                  thread,
                  kind: "direct",
                  directory,
                },
                origin: {
                  _tag: "Message",
                  message: initial.message,
                },
                prompt: snapshot.prompt,
                startedAt: DateTime.makeUnsafe(0),
                resumed: snapshot.resumed,
              }),
          },
        ).pipe(
          Layer.provide([
            models,
            Layer.succeed(Plugins.Plugins, host),
            Layer.succeed(ChatsService, chats),
          ]),
        )
        const events: Array<P.Event> = []
        const previous = yield* Schema.encodeEffect(
          Schema.Array(Schema.toCodecJson(Prompt.Message)),
        )([
          Prompt.userMessage({
            content: [Prompt.textPart({ text: "already persisted" })],
          }),
        ])
        const execution: P.ExecutionRef = {
          sessionId: "session",
          turnId: "logical-turn",
          requestKey: "request",
          attemptId: "attempt",
          machine: {
            machineId: "fixture-machine",
            incarnationId: "incarnation",
          },
        }
        let acknowledged = false
        const outcome = yield* Effect.gen(function* () {
          const executor = yield* TurnExecutor
          return yield* executor.run(
            execution,
            {
              history: previous,
              environment: null,
              system: "frozen cloud system",
              prompt: "new cloud prompt",
              promptHeld: false,
              resumed: false,
              usage: {
                inputTokens: 5,
                outputTokens: 1,
                cacheRead: 0,
                cacheWrite: 0,
                contextTokens: 6,
              },
              committedThrough: -1,
              metadata: source,
            },
            {
              beforeAction: Effect.void,
              controls: Effect.sync(() => ({
                controls: [
                  {
                    operationId: "steer",
                    execution,
                    control: {
                      _tag: "Steer",
                      text: "steering prompt",
                      metadata: steerSource,
                    },
                    acknowledged,
                  },
                ],
                next: null,
              })),
              acknowledge: () =>
                Effect.sync(() => {
                  acknowledged = true
                }),
              checkpoint: (event) =>
                Effect.sync(() => {
                  events.push(event)
                }),
            },
          )
        }).pipe(Effect.provide(Clanka.layer.pipe(Layer.provide(native))))
        expect(calls).toBe(2)
        const after = yield* Deferred.await(ended)
        expect(after.turn.id).toBe("logical-turn")
        expect(after.outcome._tag).toBe("Answered")
        expect(after.steers.map((message) => message.id)).toEqual([
          steering.message.id,
        ])
        expect(acknowledged).toBe(true)
        const savedState = events
          .filter((event) => event._tag === "NativeState")
          .at(-1)
        expect(savedState).toMatchObject({
          _tag: "NativeState",
          value: {
            version: 1,
            sourceSessionId: execution.sessionId,
            lastMessageId: steering.message.id,
            lastMessageAt: DateTime.toEpochMillis(steering.message.timestamp),
            targetChatSource: steerSource,
            tasks: [],
          },
        })
        expect(
          readFileSync(
            join(
              volume.sessions,
              "session",
              "inbox",
              Attachments.inboxName(steering.message.id, "steer.png"),
            ),
          ),
        ).toEqual(Buffer.from([40, 50, 60]))
        expect(
          existsSync(
            join(
              volume.sessions,
              "session",
              "inbox",
              Attachments.inboxName(steering.message.id, "not-admitted.png"),
            ),
          ),
        ).toBe(false)
        expect(JSON.stringify(after.appended)).not.toContain(
          "dynamic-plugin-secret",
        )
        expect(outcome._tag).toBe("Answered")
        expect(events.some((event) => event._tag === "HistoryAppended")).toBe(
          true,
        )
        expect(
          events.filter((event) => event._tag === "Usage").at(-1),
        ).toMatchObject({
          usage: { inputTokens: 11, outputTokens: 5, cacheRead: 2 },
        })
        expect(JSON.stringify({ events, outcome })).not.toContain(
          "fixture-machine-secret",
        )
        expect(JSON.stringify({ events, outcome })).not.toContain(
          "dynamic-plugin-secret",
        )
        expect(existsSync(volume.database)).toBe(false)
        expect(
          existsSync(
            join(
              volume.sessions,
              "session",
              "inbox",
              Attachments.inboxName(initial.message.id, "initial.png"),
            ),
          ),
        ).toBe(false)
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

test("cloud ingress owner-filters messages and forwards reset and stop directly to durable server admission without local entities", async () => {
  const received: Array<typeof Connector.Incoming.Type> = []
  let wakes = 0
  await Effect.runPromise(
    Effect.gen(function* () {
      const context = yield* Layer.build(
        ChatTest.layer({ platform: "discord" }),
      )
      const chat = Context.get(context, Chat.Chat)
      const platform = Context.get(context, ChatTest.ChatTest)
      const thread = yield* platform.makeThread("direct")
      const event = yield* platform.userPosts(thread, {
        text: "hello private-owner-text",
        authorId: "owner",
      })
      if (event._tag !== "MessageCreated")
        return yield* Effect.die("fixture owner message missing")
      const message = {
        ...event.message,
        attachments: [{ id: "image-id" }],
      }
      const feedback = yield* ReceiptFeedback.make({
        chats: {
          get: () => Effect.succeed(chat),
          format: () => Effect.succeed(Format.of("discord")),
          ready: () => Effect.void,
          connected: Effect.void,
        },
        connections: () => [
          { name: "discord", kind: "discord", owners: ["owner"] },
        ],
        retention: defaults.receiptRetention,
        deadline: defaults.receiptDeadline,
      })
      const ingestStarted = yield* Deferred.make<void>()
      const releaseIngest = yield* Deferred.make<void>()
      let first = true
      let cloudPolicy: "listed" | "unlisted" | "unavailable" = "unlisted"
      const localChannels: Array<string> = []
      const client = Connector.Client.of({
        get: () => Effect.die("ingress must not read shard state"),
        update: () => Effect.die("ingress must not write shard state"),
        initializeMentions: () => Effect.void,
        mentionPolicy: () =>
          Effect.suspend(() =>
            cloudPolicy === "unavailable"
              ? Effect.fail(
                  new Connector.ConnectorError({ reason: "Transport" }),
                )
              : Effect.succeed({
                  initialized: true,
                  listed: cloudPolicy === "listed",
                }),
          ),
        ingest: Effect.fnUntraced(function* (
          input: typeof Connector.Incoming.Type,
        ) {
          received.push(input)
          if (first) {
            first = false
            yield* Deferred.succeed(ingestStarted, undefined)
            yield* Deferred.await(releaseIngest)
            return yield* new Connector.ConnectorError({
              reason: "Transport",
            })
          }
          if (input.command === undefined)
            return {
              _tag: "Admitted",
              request: {
                sessionId: "session",
                requestKey: "request",
                turnId: "turn",
                createdAt: 0,
                payload: {
                  _tag: "Message",
                  text: input.text,
                  source: "chat",
                },
              },
            }
          return {
            _tag: "Reset",
            session: {
              sessionId: "session",
              threadId: "canonical-thread",
              machineId: "machine",
              revision: 1,
              ended: false,
              successorId: null,
            },
          }
        }),
      })
      const handlers = Ingress.layer(
        "workspace",
        {
          name: "discord",
          owners: () => ["owner"],
          channels: () => localChannels,
          current: () => true,
          format: Format.of("discord"),
          rename: () => undefined,
        },
        client,
        undefined,
        undefined,
        feedback,
        () =>
          Effect.sync(() => {
            wakes++
          }),
      )
      yield* Effect.gen(function* () {
        const handler = yield* ChatHandler.ChatHandler
        const waiting = yield* handler
          .handle({ ...event, message })
          .pipe(Effect.forkScoped)
        yield* Deferred.await(ingestStarted)
        const receipts = (yield* platform.messages(thread).pipe(
          Effect.repeat({
            while: (messages) =>
              !messages.some((posted) => posted.author.isSelf),
            schedule: Schedule.spaced("1 millis"),
          }),
          Effect.timeout("5 seconds"),
        )).filter((posted) => posted.author.isSelf)
        expect(receipts).toHaveLength(1)
        expect(receipts[0]?.text).toBe(Messages.receiptReceiving)
        expect(receipts[0]?.text).not.toContain("private-owner-text")
        if (receipts[0] === undefined)
          return yield* Effect.die("receipt missing")
        expect(
          yield* Effect.result(platform.click(receipts[0].id, "stop-turn")),
        ).toMatchObject({ _tag: "Failure" })
        yield* Deferred.succeed(releaseIngest, undefined)
        expect(yield* Effect.result(Fiber.join(waiting))).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "NotAccepted" },
        })
        expect(
          (yield* platform.messages(thread)).find(
            (posted) => posted.id === receipts[0]?.id,
          )?.text,
        ).toBe(Messages.receiptUncertain)
        expect(wakes).toBe(0)
        yield* handler.handle({ ...event, message })
        expect(wakes).toBe(1)
        expect(
          (yield* platform.messages(thread)).find(
            (posted) => posted.id === receipts[0]?.id,
          )?.text,
        ).toBe(Messages.receiptQueued)
        expect(
          (yield* platform.messages(thread))
            .filter((posted) => posted.author.isSelf)
            .map((posted) => posted.id),
        ).toEqual(receipts.map((posted) => posted.id))
        for (const text of ["/stop", "/new"]) {
          yield* handler.handle({
            _tag: "MessageCreated",
            thread,
            kind: "direct",
            message: { ...message, text },
            raw: null,
          })
        }
        yield* handler.handle({
          _tag: "MessageCreated",
          thread,
          kind: "direct",
          raw: null,
          message: {
            ...message,
            author: { ...message.author, id: "stranger" },
          },
        })
        yield* platform.failNext(
          "post",
          new ChatError.Forbidden({ detail: "fixture receipt failure" }),
        )
        const extra = yield* platform.userPosts(thread, {
          text: "accepted despite receipt failure",
          authorId: "owner",
        })
        yield* handler.handle(extra)
        const channel = yield* platform.makeThread("channel")
        localChannels.push(channel.id)
        const unmentioned = yield* platform.userPosts(channel, {
          text: "route by cloud policy only",
          authorId: "owner",
        })
        const beforePolicy = received.length
        yield* handler.handle(unmentioned)
        expect(received).toHaveLength(beforePolicy)
        cloudPolicy = "unavailable"
        expect(
          yield* handler.handle(unmentioned).pipe(Effect.result),
        ).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "NotAccepted" },
        })
        expect(received).toHaveLength(beforePolicy)
        localChannels.length = 0
        cloudPolicy = "listed"
        yield* handler.handle(unmentioned)
        expect(received).toHaveLength(beforePolicy + 1)
      }).pipe(Effect.provide(handlers))
    }).pipe(Effect.scoped),
  )
  expect(received).toHaveLength(6)
  expect(wakes).toBe(3)
  expect(received.map((input) => input.command)).toEqual([
    undefined,
    undefined,
    "stop",
    "reset",
    undefined,
    undefined,
  ])
  expect(received[0]).toMatchObject({
    workspaceId: "workspace",
    connectionId: "discord",
    actorId: "owner",
    attachments: ["image-id"],
  })
})
