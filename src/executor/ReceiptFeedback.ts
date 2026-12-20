import { Duration, Effect, Semaphore } from "effect"
import { ChatThread } from "effect/chat"
import type { Connection } from "../Connections.ts"
import type { Chats, ChatService } from "../daemon/Chats.ts"
import * as Messages from "../Messages.ts"
import type { ChatSource } from "../cloud-connectors/Client.ts"
import { authorizedChat } from "./LocalSessionLive.ts"

export interface Feedback {
  readonly received: (source: typeof ChatSource.Type) => Effect.Effect<void>
  readonly queued: (messageId: string) => Effect.Effect<void>
  readonly uncertain: (messageId: string) => Effect.Effect<void>
  readonly discard: (messageId: string) => Effect.Effect<void>
  readonly take: (messageId: string) => Effect.Effect<string | undefined>
}

export const make = Effect.fnUntraced(function* (options: {
  readonly chats: Chats["Service"]
  readonly connections: () => ReadonlyArray<Connection>
  readonly retention: Duration.Duration
  readonly deadline: Duration.Duration
}) {
  const scope = yield* Effect.scope
  const mutex = yield* Semaphore.make(1)
  const seen = new Set<string>()
  const entries = new Map<
    string,
    {
      readonly id: string
      readonly chat: ChatService
      readonly thread: ChatThread.ChatThread
    }
  >()
  const unavailable = () =>
    Effect.logWarning("Discord receipt feedback is unavailable")
  const discard = Effect.fnUntraced(function* (
    messageId: string,
    expectedId?: string,
  ) {
    const entry = entries.get(messageId)
    if (
      entry === undefined ||
      (expectedId !== undefined && expectedId !== entry.id)
    )
      return
    entries.delete(messageId)
    yield* entry.chat
      .delete(entry.thread, entry.id)
      .pipe(Effect.timeout(options.deadline), Effect.catch(unavailable))
  }, mutex.withPermits(1))
  yield* Effect.addFinalizer(() =>
    Effect.forEach([...entries.keys()], (key) => discard(key), {
      discard: true,
    }),
  )
  const update = Effect.fnUntraced(function* (
    messageId: string,
    markdown: string,
  ) {
    const entry = entries.get(messageId)
    if (entry === undefined) return
    yield* entry.chat
      .edit(entry.thread, entry.id, { markdown })
      .pipe(Effect.timeout(options.deadline), Effect.catch(unavailable))
  }, mutex.withPermits(1))
  return {
    received: Effect.fnUntraced(
      function* (source: typeof ChatSource.Type) {
        if (seen.has(source.messageId)) return
        const chat = yield* authorizedChat(
          options.chats,
          options.connections,
          source,
        )
        const thread = ChatThread.make(source.platform, source.threadId)
        const posted = yield* chat
          .post(thread, { markdown: Messages.receiptReceiving })
          .pipe(Effect.timeout(options.deadline))
        entries.set(source.messageId, { id: posted.id, chat, thread })
        seen.add(source.messageId)
        yield* Effect.sleep(options.retention).pipe(
          Effect.andThen(discard(source.messageId, posted.id)),
          Effect.andThen(Effect.sync(() => void seen.delete(source.messageId))),
          Effect.forkIn(scope),
        )
      },
      mutex.withPermits(1),
      Effect.catch(unavailable),
      Effect.asVoid,
    ),
    queued: (messageId) => update(messageId, Messages.receiptQueued),
    uncertain: (messageId) => update(messageId, Messages.receiptUncertain),
    discard: (messageId) => discard(messageId),
    take: (messageId) =>
      Effect.sync(() => {
        const entry = entries.get(messageId)
        entries.delete(messageId)
        return entry?.id
      }).pipe(mutex.withPermits(1)),
  } satisfies Feedback
})
