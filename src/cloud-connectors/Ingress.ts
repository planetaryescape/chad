import { Effect } from "effect"
import { ChatEvent, ChatHandler, ChatThread } from "effect/chat"
import type * as Chats from "../daemon/Chats.ts"
import type * as Notices from "../daemon/Notices.ts"
import type * as ReceiptFeedback from "../executor/ReceiptFeedback.ts"
import type * as Connector from "./Client.ts"

export const layer = (
  workspaceId: string,
  connection: Chats.Live,
  client: Connector.Client["Service"],
  arrived: (
    destination: Notices.Destination & { readonly direct: boolean },
  ) => Effect.Effect<void> = () => Effect.void,
  before?: (
    event: Extract<ChatEvent.ChatEvent, { readonly _tag: "MessageCreated" }>,
    text: string,
  ) => Effect.Effect<boolean, ChatHandler.NotAccepted>,
  feedback?: ReceiptFeedback.Feedback,
  wake: () => Effect.Effect<void> = () => Effect.void,
) =>
  ChatHandler.layer(
    Effect.fnUntraced(function* (event: ChatEvent.ChatEvent) {
      if (event._tag !== "MessageCreated") return
      const message = event.message
      if (
        !connection.current() ||
        message.author.isSelf ||
        message.author.isBot ||
        !connection.owners().includes(message.author.id) ||
        event.thread.platform !== "discord"
      )
        return
      if (
        event.kind !== "direct" &&
        event.kind !== "thread" &&
        !message.mentions.some((mention) => mention.isSelf)
      ) {
        const policy = yield* client
          .mentionPolicy({
            workspaceId,
            connectionId: connection.name,
            actorId: message.author.id,
            threadId: event.thread.id,
          })
          .pipe(Effect.mapError(() => new ChatHandler.NotAccepted({})))
        if (!policy.initialized) return yield* new ChatHandler.NotAccepted({})
        if (!policy.listed) return
      }
      let text = message.text
      for (const mention of message.mentions
        .filter((mention) => mention.isSelf)
        .toSorted((a, b) => b.start - a.start)) {
        text = text.slice(0, mention.start) + text.slice(mention.end)
      }
      text = text.trim()
      if (before !== undefined && (yield* before(event, text))) {
        yield* arrived({
          connection: connection.name,
          thread: ChatThread.toString(event.thread),
          direct: event.kind === "direct",
        })
        return
      }
      const word = text.split(/\s+/)[0]?.toLowerCase()
      let command: "stop" | "reset" | undefined
      if (word === "/stop") command = "stop"
      if (word === "/new") command = "reset"
      if (
        text === "" &&
        message.attachments.length === 0 &&
        command === undefined
      )
        return
      const receiving =
        command === undefined
          ? (feedback?.received({
              _tag: "ChatSource",
              version: 1,
              connection: connection.name,
              platform: "discord",
              actorId: message.author.id,
              threadId: event.thread.id,
              messageId: message.id,
              attachments: message.attachments.map(
                (attachment) => attachment.id,
              ),
            }) ?? Effect.void)
          : Effect.void
      const [, accepted] = yield* Effect.all(
        [
          receiving,
          client
            .ingest({
              workspaceId,
              connectionId: connection.name,
              actorId: message.author.id,
              threadId: event.thread.id,
              messageId: message.id,
              text,
              platform: "discord",
              attachments: message.attachments.map(
                (attachment) => attachment.id,
              ),
              ...(command === undefined ? {} : { command }),
            })
            .pipe(
              Effect.tap((accepted) =>
                accepted._tag === "Admitted" ? wake() : Effect.void,
              ),
              Effect.tapError(() =>
                command === undefined
                  ? (feedback?.uncertain(message.id) ?? Effect.void)
                  : Effect.void,
              ),
              Effect.mapError(() => new ChatHandler.NotAccepted({})),
            ),
        ],
        { concurrency: "unbounded" },
      )
      if (command === undefined && feedback !== undefined) {
        if (accepted._tag === "Admitted") yield* feedback.queued(message.id)
        else yield* feedback.discard(message.id)
      }
      yield* arrived({
        connection: connection.name,
        thread: ChatThread.toString(event.thread),
        direct: event.kind === "direct",
      })
    }),
  )
