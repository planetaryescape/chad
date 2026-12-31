import { Effect, Match, Option, Result, Schema } from "effect"
import {
  Chat,
  ChatEvent,
  ChatInteraction,
  ChatMarkdown,
  ChatThread,
  ChatUi,
} from "effect/chat"
import * as Messages from "../Messages.ts"
import * as ModelSpec from "../ModelSpec.ts"
import type * as Connector from "../cloud-connectors/Client.ts"
import type * as Apply from "../daemon/Apply.ts"
import type * as Chats from "../daemon/Chats.ts"
import type * as Mcp from "../daemon/Mcp.ts"
import type * as Once from "../daemon/Once.ts"
import { McpLoginPaste } from "../plugins/request-mcp-login/Form.ts"
import {
  parseSecretRequest,
  SecretForm,
} from "../plugins/request-secret/Form.ts"
import type * as Interactions from "./Interactions.ts"
import { CloudError } from "./Protocol.ts"
import { ModelSettings } from "./Wire.ts"

type Command = keyof Interactions.CommandPorts
type Message = Extract<ChatEvent.ChatEvent, { readonly _tag: "MessageCreated" }>

export interface Options {
  readonly workspaceId: string
  readonly machineId: string
  readonly connection: Chats.Live
  readonly client: Connector.Client["Service"]
  readonly repository: Effect.Effect<Apply.Commands>
  readonly mcp: Pick<Mcp.Mcp, "login">
  readonly once: Once.Daemon
  readonly claim: (input: {
    readonly eventId: string
    readonly command: "model"
    readonly thread: ChatThread.ChatThread
    readonly userId: string
  }) => Effect.Effect<boolean, unknown>
  readonly accepted: (
    receipt: typeof Connector.Accepted.Type,
    context: {
      readonly thread: ChatThread.ChatThread
      readonly userId: string
    },
  ) => Effect.Effect<void, unknown>
  readonly secretTarget: (
    thread: ChatThread.ChatThread,
    userId: string,
  ) => Effect.Effect<{ readonly machineId: string } | null, unknown>
  readonly secretSaved: (input: {
    readonly eventId: string
    readonly thread: ChatThread.ChatThread
    readonly userId: string
    readonly name: string
    readonly tag: string
    readonly reloaded: boolean
  }) => Effect.Effect<boolean, unknown>
}

const Identity = Schema.Struct({ id: Schema.NonEmptyString })
const commandName = Schema.Literals([
  "stop",
  "new",
  "status",
  "model",
  "safe",
  "mention",
])

export const make = Effect.fnUntraced(function* (options: Options) {
  const chat = yield* Chat.Chat
  const { connection } = options
  const owner = (userId: string) =>
    connection.current() && connection.owners().includes(userId)
  const identity = (raw: Schema.Json) =>
    Schema.decodeUnknownEffect(Identity)(raw).pipe(
      Effect.map(({ id }) => `interaction/${id}`),
      Effect.mapError(
        () =>
          new CloudError({
            operation: "interaction-id",
            reason: "InvalidInput",
          }),
      ),
    )
  const post = (thread: ChatThread.ChatThread, userId: string) =>
    Effect.fnUntraced(
      function* (markdown: string) {
        if (!owner(userId)) return
        yield* ChatMarkdown.post(thread, markdown).pipe(
          Effect.provideService(Chat.Chat, chat),
        )
      },
      Effect.catchCause(() =>
        Effect.logError("A command response could not be posted"),
      ),
      Effect.asVoid,
    )
  const remote = Effect.fnUntraced(function* (
    command: Command,
    eventId: string,
    thread: ChatThread.ChatThread,
    userId: string,
    text = "",
    model?: typeof ModelSettings.Type,
    threadKind?: ChatEvent.ThreadKind,
  ) {
    if (!owner(userId) || thread.platform !== "discord") return
    const receipt = yield* options.client.ingest({
      workspaceId: options.workspaceId,
      connectionId: connection.name,
      actorId: userId,
      threadId: thread.id,
      messageId: eventId,
      text,
      platform: "discord",
      command: command === "new" ? "reset" : command,
      ...(model === undefined ? {} : { model }),
      ...(threadKind === undefined ? {} : { threadKind }),
    })
    yield* options.accepted(receipt, { thread, userId })
  })
  const dispatch = Effect.fnUntraced(function* (
    command: Command,
    eventId: string,
    text: string,
    thread: ChatThread.ChatThread,
    userId: string,
    kind?: ChatEvent.ThreadKind,
  ) {
    if (!owner(userId) || thread.platform !== "discord") return
    if (command === "model") {
      const parsed = ModelSpec.parseWords(
        text.trim().split(/\s+/).filter(Boolean),
      )
      const settings = Result.isFailure(parsed)
        ? Option.none()
        : Schema.decodeUnknownOption(ModelSettings, {
            onExcessProperty: "error",
          })(parsed.success)
      if (Option.isNone(settings)) {
        if (!(yield* options.claim({ eventId, command, thread, userId })))
          return
        return yield* post(thread, userId)(Messages.modelUsage)
      }
      return yield* remote(command, eventId, thread, userId, "", settings.value)
    }
    if (command === "safe") {
      const to = text.trim().toLowerCase()
      return yield* remote(
        command,
        eventId,
        thread,
        userId,
        to === "on" || to === "off" ? to : "",
      )
    }
    if (command === "stop" || command === "new" || command === "status")
      return yield* remote(command, eventId, thread, userId)
    yield* Match.value(command).pipe(
      Match.when("mention", () =>
        Effect.gen(function* () {
          const found =
            kind ??
            (yield* chat.getThread(thread).pipe(
              Effect.map((info) => info.kind),
              Effect.orElseSucceed(() => undefined),
            ))
          const to = text.trim().toLowerCase()
          yield* remote(
            command,
            eventId,
            thread,
            userId,
            to === "on" || to === "off" ? to : "",
            undefined,
            found,
          )
        }),
      ),
      Match.exhaustive,
    )
  })
  const slash = (command: Command) =>
    Effect.fnUntraced(function* (event: ChatInteraction.CommandInvoked) {
      if (!owner(event.userId))
        return ChatInteraction.respond({
          markdown: Messages.commandNotOwner,
          visibility: "ephemeral",
        })
      const eventId = yield* identity(event.raw)
      yield* dispatch(command, eventId, event.text, event.thread, event.userId)
      return ChatInteraction.ack
    })
  const commands: Interactions.CommandPorts = {
    stop: slash("stop"),
    new: slash("new"),
    status: slash("status"),
    model: slash("model"),
    safe: slash("safe"),
    mention: slash("mention"),
  }
  const native: Interactions.NativePorts = {
    stop: Effect.fnUntraced(function* (event) {
      if (!owner(event.userId)) return
      yield* remote(
        "stop",
        yield* identity(event.raw),
        event.thread,
        event.userId,
      )
    }),
    secretOpen: Effect.fnUntraced(function* (
      event: ChatInteraction.Click<string>,
    ) {
      if (!owner(event.userId)) return ChatInteraction.ack
      const target = yield* options
        .secretTarget(event.thread, event.userId)
        .pipe(Effect.orElseSucceed(() => null))
      if (!owner(event.userId)) return ChatInteraction.ack
      if (target?.machineId === options.machineId)
        return SecretForm.open({ metadata: event.value })
      const { name } = parseSecretRequest(event.value)
      yield* post(
        event.thread,
        event.userId,
      )(Messages.cloudSecretExecutorHandoff(name, target?.machineId))
      return ChatInteraction.ack
    }),
    secret: Effect.fnUntraced(function* (event) {
      if (!owner(event.userId)) return
      const eventId = yield* identity(event.raw)
      const { name, tag } = parseSecretRequest(event.metadata)
      const say = post(event.thread, event.userId)
      const target = yield* options
        .secretTarget(event.thread, event.userId)
        .pipe(Effect.orElseSucceed(() => null))
      if (!owner(event.userId)) return
      if (target?.machineId !== options.machineId)
        return yield* say(
          Messages.cloudSecretExecutorHandoff(name, target?.machineId),
        )
      const repository = yield* options.repository
      if (!owner(event.userId)) return
      options.once.hide("cloud-executor", name, event.values.value)
      const output = yield* repository.run(
        {
          _tag: "SecretSet",
          name,
          value: event.values.value,
          note: event.values.note,
        },
        {
          session: undefined,
          chat: true,
          guard: () => owner(event.userId),
          verify: Effect.suspend(() =>
            options.secretTarget(event.thread, event.userId),
          ).pipe(
            Effect.map(
              (target) =>
                owner(event.userId) && target?.machineId === options.machineId,
            ),
            Effect.orElseSucceed(() => false),
          ),
          refusal: Messages.cloudSecretExecutorHandoff(name, undefined),
        },
        say,
      )
      if (!owner(event.userId)) return
      const text = [...output.stdout, ...output.stderr]
        .join("\n")
        .split("\n")
        .map(connection.format.subtext)
        .join("\n")
      if (output.code === 0 && event.messageId !== undefined) {
        yield* chat
          .edit(event.thread, event.messageId, { markdown: text, actions: [] })
          .pipe(Effect.catchCause(() => say(text)))
      } else yield* say(text)
      if (output.stored === true && tag !== undefined && owner(event.userId)) {
        const accepted = yield* options.secretSaved({
          eventId,
          thread: event.thread,
          userId: event.userId,
          name,
          tag,
          reloaded: output.code === 0,
        })
        if (!accepted) yield* say(Messages.cloudSecretStoredNoResume(name))
      }
    }),
    mcpBegin: Effect.fnUntraced(function* (event) {
      if (!owner(event.userId)) return
      const say = post(event.thread, event.userId)
      const result = yield* Effect.result(options.mcp.login.begin(event.value))
      if (!owner(event.userId)) return
      if (Result.isFailure(result)) return yield* say(result.failure)
      const url = result.success
      const button = url.length <= 512
      const message = {
        markdown: [
          Messages.mcpLoginSteps(event.value),
          ...(button ? [] : [Messages.mcpLoginLink(url)]),
        ].join("\n"),
        actions: [
          ...(button
            ? [ChatUi.linkButton({ label: Messages.mcpLoginOpenLabel, url })]
            : []),
          McpLoginPaste.of(event.value, { label: Messages.mcpLoginPasteLabel }),
        ],
      }
      const { limits, measure } = yield* chat.descriptor(event.thread.platform)
      if (!owner(event.userId)) return
      if (measure(message.markdown, message.actions) > limits.messageLength)
        return yield* say(Messages.mcpLoginUnposted(event.value, true))
      yield* chat
        .post(event.thread, message)
        .pipe(
          Effect.catchCause(() =>
            say(Messages.mcpLoginUnposted(event.value, false)),
          ),
        )
    }),
    mcpFinish: Effect.fnUntraced(function* (event) {
      if (!owner(event.userId)) return
      const repository = yield* options.repository
      if (!owner(event.userId)) return
      options.once.hide("cloud-executor", "mcp-callback", event.values.address)
      const say = post(event.thread, event.userId)
      const output = yield* repository.run(
        {
          _tag: "McpLoginFinish",
          server: event.metadata,
          address: event.values.address,
        },
        { session: undefined, chat: true, guard: () => owner(event.userId) },
        say,
      )
      yield* say(
        [...output.stdout, ...output.stderr]
          .join("\n")
          .split("\n")
          .map(connection.format.subtext)
          .join("\n"),
      )
    }),
  }
  const text = Effect.fnUntraced(function* (
    event: Message,
    text = event.message.text,
  ) {
    const parts = text.trim().split(/\s+/)
    const word = parts.shift()?.toLowerCase()
    if (word === undefined || !word.startsWith("/")) return false
    const parsed = Schema.decodeUnknownOption(commandName)(word.slice(1))
    if (Option.isNone(parsed)) return false
    if (event.message.author.isSelf || event.message.author.isBot) return true
    yield* dispatch(
      parsed.value,
      event.message.id,
      parts.join(" "),
      event.thread,
      event.message.author.id,
      event.kind,
    )
    return true
  })
  return { commands, native, text }
})
