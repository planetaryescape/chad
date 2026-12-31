import { Effect, Match, Option, Result, Schema } from "effect"
import {
  Chat,
  type ChatEvent,
  ChatInteraction,
  ChatMarkdown,
  type ChatThread,
} from "effect/chat"
import * as Messages from "../Messages.ts"
import * as ModelSpec from "../ModelSpec.ts"
import type * as Chats from "../daemon/Chats.ts"
import type * as Interactions from "../executor/Interactions.ts"
import { CloudError } from "../executor/Protocol.ts"
import { ModelSettings } from "../executor/Wire.ts"
import type * as Connector from "./Client.ts"

type Command = keyof Interactions.CommandPorts
type Message = Extract<ChatEvent.ChatEvent, { readonly _tag: "MessageCreated" }>

export interface Options {
  readonly workspaceId: string
  readonly connection: Chats.Live
  readonly client: Connector.Client["Service"]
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

export const interactionId = (raw: Schema.Json) =>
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

/** Ordinary command intake needs connection authority, never executor services. */
export const make = Effect.fn("CloudConnector.Commands.make")(function* (
  options: Options,
) {
  const chat = yield* Chat.Chat
  const { connection } = options
  const owner = (userId: string) =>
    connection.current() && connection.owners().includes(userId)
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
        if (!owner(userId)) return
        return yield* ChatMarkdown.post(thread, Messages.modelUsage).pipe(
          Effect.provideService(Chat.Chat, chat),
          Effect.catchCause(() =>
            Effect.logError("A command response could not be posted"),
          ),
          Effect.asVoid,
        )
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
      yield* dispatch(
        command,
        yield* interactionId(event.raw),
        event.text,
        event.thread,
        event.userId,
      )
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
  const stop = Effect.fnUntraced(function* (
    event: ChatInteraction.Click<undefined>,
  ) {
    if (!owner(event.userId)) return
    yield* remote(
      "stop",
      yield* interactionId(event.raw),
      event.thread,
      event.userId,
    )
  })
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
  return { commands, stop, text }
})
