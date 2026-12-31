import { Effect, Layer } from "effect"
import { Chat, ChatInteraction, ChatMarkdown } from "effect/chat"
import * as Messages from "../Messages.ts"
import type { Live } from "../daemon/Chats.ts"
import * as SlashCommands from "../daemon/SlashCommands.ts"
import { StopButton } from "../daemon/StatusMessage.ts"
import type * as Commands from "./Commands.ts"

const group = ChatInteraction.group(StopButton).merge(SlashCommands.all)

/** Sensitive and plugin controls never open forms or enter cloud storage here. */
export const layer = (
  connection: Live,
  intake: Effect.Success<ReturnType<typeof Commands.make>>,
) => {
  const owner = (id: string) =>
    connection.current() && connection.owners().includes(id)
  const own = group
    .toLayer(
      Effect.gen(function* () {
        const scope = yield* Effect.scope
        const command = (id: keyof typeof intake.commands) =>
          Effect.fnUntraced(function* (event: ChatInteraction.CommandInvoked) {
            const reply = yield* intake.commands[id](event).pipe(
              Effect.orElseSucceed(() =>
                ChatInteraction.respond({
                  markdown: Messages.connectorCommandFailed,
                  visibility: "ephemeral",
                }),
              ),
            )
            return reply._tag === "Ack"
              ? ChatInteraction.respond({
                  markdown: Messages.commandTaken(event.id),
                  visibility: "ephemeral",
                })
              : reply
          })
        return group.of({
          "stop-turn": Effect.fnUntraced(function* (event) {
            if (owner(event.userId))
              yield* intake.stop(event).pipe(
                Effect.catch(() =>
                  Effect.logError(Messages.connectorCommandFailed),
                ),
                Effect.forkIn(scope),
              )
            return ChatInteraction.ack
          }),
          stop: command("stop"),
          new: command("new"),
          status: command("status"),
          model: command("model"),
          safe: command("safe"),
          mention: command("mention"),
        })
      }),
    )
    .pipe(Layer.provideMerge(ChatInteraction.layer()))
  return Layer.effect(
    ChatInteraction.Handler,
    Effect.gen(function* () {
      const native = yield* ChatInteraction.Handler
      const chat = yield* Chat.Chat
      const scope = yield* Effect.scope
      return ChatInteraction.Handler.of({
        ...native,
        click: (event) =>
          group.definitions.has(event.id)
            ? native.click(event)
            : Effect.gen(function* () {
                if (owner(event.userId))
                  yield* ChatMarkdown.post(
                    event.thread,
                    Messages.connectorLocalInput,
                  ).pipe(
                    Effect.provideService(Chat.Chat, chat),
                    Effect.catch(() =>
                      Effect.logWarning(Messages.connectorCommandFailed),
                    ),
                    Effect.forkIn(scope),
                  )
                return ChatInteraction.ack
              }),
        submit: () => Effect.succeed(ChatInteraction.close),
      })
    }),
  ).pipe(Layer.provide(own))
}
