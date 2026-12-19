import { Effect, Layer } from "effect"
import { Chat, ChatInteraction, ChatMarkdown, ChatThread } from "effect/chat"
import * as Messages from "../Messages.ts"
import type { Live } from "../daemon/Chats.ts"
import type * as Once from "../daemon/Once.ts"
import type * as Plugins from "../daemon/Plugins.ts"
import * as SlashCommands from "../daemon/SlashCommands.ts"
import { StopButton } from "../daemon/StatusMessage.ts"
import {
  McpLoginButton,
  McpLoginForm,
  McpLoginPaste,
} from "../plugins/request-mcp-login/Form.ts"
import {
  OnceButton,
  OnceForm,
  SecretButton,
  SecretForm,
} from "../plugins/request-secret/Form.ts"

export type CommandPorts = {
  readonly [Id in "stop" | "new" | "status" | "model" | "safe" | "mention"]: (
    event: ChatInteraction.CommandInvoked,
  ) => Effect.Effect<ChatInteraction.CommandReply, unknown>
}

type Input<D extends ChatInteraction.Definition> = Parameters<
  ChatInteraction.HandlerFor<D>
>[0]

export interface NativePorts {
  readonly stop: (
    event: Input<typeof StopButton>,
  ) => Effect.Effect<void, unknown>
  readonly secretOpen: (
    event: Input<typeof SecretButton>,
  ) => Effect.Effect<ChatInteraction.ClickReply, unknown>
  readonly secret: (
    event: Input<typeof SecretForm>,
  ) => Effect.Effect<void, unknown>
  readonly mcpBegin: (
    event: Input<typeof McpLoginButton>,
  ) => Effect.Effect<void, unknown>
  readonly mcpFinish: (
    event: Input<typeof McpLoginForm>,
  ) => Effect.Effect<void, unknown>
}

export interface Options {
  readonly connection: Live
  readonly plugins: Effect.Effect<Plugins.Plugins["Service"]>
  readonly commands: CommandPorts
  readonly native: NativePorts
  readonly once: Once.Daemon
}

const group = ChatInteraction.group(
  StopButton,
  SecretButton,
  SecretForm,
  OnceButton,
  OnceForm,
  McpLoginButton,
  McpLoginPaste,
  McpLoginForm,
).merge(SlashCommands.all)

export const ownIds: ReadonlySet<string> = new Set(group.definitions.keys())

export const layer = (options: Options) => {
  const { connection } = options
  const owner = (id: string) =>
    connection.current() && connection.owners().includes(id)
  const own = group
    .toLayer(
      Effect.gen(function* () {
        const scope = yield* Effect.scope
        const chat = yield* Chat.Chat
        const launch = (
          userId: string,
          work: () => Effect.Effect<void, unknown>,
          failure: string,
        ) =>
          Effect.suspend(() => (owner(userId) ? work() : Effect.void)).pipe(
            Effect.catchCause(() => Effect.logError(failure)),
            Effect.forkIn(scope),
            Effect.asVoid,
          )
        const command = (id: keyof CommandPorts) =>
          Effect.fnUntraced(function* (event: ChatInteraction.CommandInvoked) {
            if (!owner(event.userId)) {
              return ChatInteraction.respond({
                markdown: Messages.commandNotOwner,
                visibility: "ephemeral",
              })
            }
            return yield* Effect.suspend(() =>
              options.commands[id](event),
            ).pipe(
              Effect.catchCause(() =>
                Effect.logError("A slash command failed").pipe(
                  Effect.as(ChatInteraction.ack),
                ),
              ),
              Effect.map((reply) =>
                reply._tag === "Ack"
                  ? ChatInteraction.respond({
                      markdown: Messages.commandTaken(event.id),
                      visibility: "ephemeral",
                    })
                  : reply,
              ),
            )
          })
        return group.of({
          "stop-turn": Effect.fnUntraced(function* (event) {
            yield* launch(
              event.userId,
              () => options.native.stop(event),
              "A stop could not be delivered",
            )
            return ChatInteraction.ack
          }),
          secret: (event) =>
            Effect.suspend(() =>
              owner(event.userId)
                ? options.native.secretOpen(event)
                : Effect.succeed(ChatInteraction.ack),
            ).pipe(
              Effect.catchCause(() =>
                Effect.logError("A secret request could not be opened").pipe(
                  Effect.as(ChatInteraction.ack),
                ),
              ),
            ),
          "secret-form": Effect.fnUntraced(function* (event) {
            yield* launch(
              event.userId,
              () => options.native.secret(event),
              "A secret could not be saved",
            )
            return ChatInteraction.close
          }),
          once: (event) =>
            Effect.succeed(
              owner(event.userId) && options.once.waiting(event.value)
                ? OnceForm.open({ metadata: event.value })
                : ChatInteraction.ack,
            ),
          "once-form": Effect.fnUntraced(function* (event) {
            if (!owner(event.userId)) return ChatInteraction.close
            const taken = options.once.submit(
              event.metadata,
              ChatThread.toString(event.thread),
              event.values.value.trim(),
            )
            if (!taken) {
              yield* launch(
                event.userId,
                () =>
                  ChatMarkdown.post(
                    event.thread,
                    connection.format.subtext(Messages.onceLate),
                  ).pipe(Effect.provideService(Chat.Chat, chat), Effect.asVoid),
                "A message could not be posted",
              )
            }
            return ChatInteraction.close
          }),
          "mcp-login": Effect.fnUntraced(function* (event) {
            yield* launch(
              event.userId,
              () => options.native.mcpBegin(event),
              "An MCP sign-in could not begin",
            )
            return ChatInteraction.ack
          }),
          "mcp-login-paste": (event) =>
            Effect.succeed(
              owner(event.userId)
                ? McpLoginForm.open({ metadata: event.value })
                : ChatInteraction.ack,
            ),
          "mcp-login-form": Effect.fnUntraced(function* (event) {
            yield* launch(
              event.userId,
              () => options.native.mcpFinish(event),
              "An MCP sign-in could not finish",
            )
            return ChatInteraction.close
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
      const plugin = Effect.fnUntraced(function* <A>(
        userId: string,
        fallback: A,
        dispatch: (host: Plugins.Plugins["Service"]) => Effect.Effect<A>,
      ) {
        if (!owner(userId)) return fallback
        const host = yield* options.plugins
        yield* host.ready
        if (!owner(userId)) return fallback
        return yield* dispatch(host)
      })
      return ChatInteraction.Handler.of({
        ...native,
        click: (event) =>
          ownIds.has(event.id)
            ? native.click(event)
            : plugin(event.userId, ChatInteraction.ack, (host) =>
                host.interactions.click(event),
              ),
        submit: (event) =>
          ownIds.has(event.id)
            ? native.submit(event)
            : plugin(event.userId, ChatInteraction.close, (host) =>
                host.interactions.submit(event),
              ),
      })
    }),
  ).pipe(Layer.provide(own))
}
