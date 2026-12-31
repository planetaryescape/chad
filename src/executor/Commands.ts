import { Effect, Result } from "effect"
import {
  Chat,
  ChatInteraction,
  ChatMarkdown,
  type ChatThread,
  ChatUi,
} from "effect/chat"
import * as Messages from "../Messages.ts"
import * as Intake from "../cloud-connectors/Commands.ts"
import type * as Apply from "../daemon/Apply.ts"
import type * as Mcp from "../daemon/Mcp.ts"
import type * as Once from "../daemon/Once.ts"
import { McpLoginPaste } from "../plugins/request-mcp-login/Form.ts"
import {
  parseSecretRequest,
  SecretForm,
} from "../plugins/request-secret/Form.ts"
import type * as Interactions from "./Interactions.ts"

export interface Options extends Intake.Options {
  readonly machineId: string
  readonly repository: Effect.Effect<Apply.Commands>
  readonly mcp: Pick<Mcp.Mcp, "login">
  readonly once: Once.Daemon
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

export const make = Effect.fnUntraced(function* (options: Options) {
  const chat = yield* Chat.Chat
  const intake = yield* Intake.make(options)
  const { connection } = options
  const owner = (userId: string) =>
    connection.current() && connection.owners().includes(userId)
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
  const native: Interactions.NativePorts = {
    stop: intake.stop,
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
      const eventId = yield* Intake.interactionId(event.raw)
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
  return { commands: intake.commands, native, text: intake.text }
})
