import { randomUUID } from "node:crypto"
import {
  DateTime,
  Duration,
  Effect,
  Exit,
  Match,
  Option,
  Schema,
  Semaphore,
  Stream,
} from "effect"
import { Chat, type ChatError, type ChatMessage, ChatThread } from "effect/chat"
import type { Chats } from "../daemon/Chats.ts"
import * as ChatOperation from "./ChatOperation.ts"
import { ConnectorError, makeRequest, type ScopedConfig } from "./Client.ts"

const unknown: ChatOperation.Result = { _tag: "Unknown" }
const invalid: ChatOperation.Result = {
  _tag: "Failed",
  reason: "InvalidResponse",
  retry: "denied",
}

const projectMessage = (message: ChatMessage.ChatMessage) => ({
  id: message.id,
  thread: message.thread,
  author: message.author,
  text: message.text,
  mentions: message.mentions,
  ...(message.replyTo === undefined ? {} : { replyTo: message.replyTo }),
  attachments: message.attachments,
  timestamp: DateTime.toEpochMillis(message.timestamp),
  raw: message.raw,
})

const dispatch = Effect.fnUntraced(
  function* (
    chats: Pick<Chats["Service"], "get">,
    request: ChatOperation.Request,
  ): Effect.fn.Return<unknown, ChatError.ChatError> {
    const chat = yield* chats.get(request.target.connectionId)
    // Ingress stores Discord's opaque channel id, not a formatted ChatThread.
    const thread = ChatThread.make("discord", request.target.threadId)
    return yield* Match.value(request.operation).pipe(
      Match.tag("post", (operation) =>
        chat
          .post(thread, {
            markdown: operation.markdown,
            replyTo: operation.replyTo,
            actions: operation.actions,
          })
          .pipe(
            Effect.map((posted) => ({
              _tag: "post" as const,
              id: posted.id,
              thread: posted.thread,
              timestamp: DateTime.toEpochMillis(posted.timestamp),
            })),
          ),
      ),
      Match.tag("edit", (operation) =>
        chat
          .edit(thread, operation.messageId, {
            markdown: operation.markdown,
            actions: operation.actions,
          })
          .pipe(Effect.as({ _tag: "edit" as const })),
      ),
      Match.tag("delete", (operation) =>
        chat
          .delete(thread, operation.messageId)
          .pipe(Effect.as({ _tag: "delete" as const })),
      ),
      Match.tag("fetchMessage", (operation) =>
        chat.fetchMessage(thread, operation.messageId).pipe(
          Effect.map((message) => ({
            _tag: "fetchMessage" as const,
            message: projectMessage(message),
          })),
        ),
      ),
      Match.tag("getThread", () =>
        chat.getThread(thread).pipe(
          Effect.map((info) => ({
            _tag: "getThread" as const,
            info: {
              thread: info.thread,
              kind: info.kind,
              ...(info.name === undefined ? {} : { name: info.name }),
              ...(info.topic === undefined ? {} : { topic: info.topic }),
              ...(info.parent === undefined ? {} : { parent: info.parent }),
              ...(info.createdAt === undefined
                ? {}
                : { createdAt: DateTime.toEpochMillis(info.createdAt) }),
              raw: info.raw,
            },
          })),
        ),
      ),
      Match.tag("opener", () =>
        Effect.gen(function* () {
          const info = yield* chat.getThread(thread)
          if (
            info.thread.platform !== thread.platform ||
            info.thread.id !== thread.id
          )
            return invalid
          const message = yield* chat.opener(thread)
          return {
            _tag: "opener" as const,
            parent: info.parent ?? null,
            message: Option.isSome(message)
              ? projectMessage(message.value)
              : null,
          }
        }),
      ),
      Match.tag("history", (operation) =>
        Effect.gen(function* () {
          const info = yield* chat.getThread(thread)
          if (
            info.thread.platform !== thread.platform ||
            info.thread.id !== thread.id
          )
            return invalid
          const fetched = yield* chat
            .history(thread, {
              direction: operation.direction,
              ...(operation.from === undefined ? {} : { from: operation.from }),
            })
            .pipe(Stream.take(operation.limit + 1), Stream.runCollect)
          const messages = fetched.slice(0, operation.limit).map(projectMessage)
          const page = {
            _tag: "history" as const,
            messages,
            parent: info.parent ?? null,
            next:
              fetched.length > operation.limit
                ? (messages.at(-1)?.id ?? null)
                : null,
          }
          // Keep messages whole. A byte-limited page advances from its last included message.
          while (
            new TextEncoder().encode(JSON.stringify(page)).byteLength >
            ChatOperation.maxResultBytes
          ) {
            if (messages.length <= 1) return invalid
            messages.pop()
            page.next = messages.at(-1)?.id ?? null
          }
          return page
        }),
      ),
      Match.exhaustive,
    )
  },
  Chat.withoutRetries,
  Effect.orElseSucceed((error) => ({
    _tag: "Failed" as const,
    reason: error.reason._tag,
    retry: error.retry,
    ...(error.retryAfter === undefined
      ? {}
      : { retryAfterMs: Duration.toMillis(error.retryAfter) }),
  })),
)

/** Dispatches reserved cloud chat operations through native Chats, never an executor. */
export const make = Effect.fn("CloudConnector.ChatDelivery.make")(
  function* (options: {
    readonly config: ScopedConfig
    readonly workspaceId: string
    readonly connections: ReadonlyArray<string>
    readonly chats: Pick<Chats["Service"], "get">
  }) {
    const request = yield* makeRequest(options.config)
    const mutex = yield* Semaphore.make(1)
    const owner = {
      workspaceId: options.workspaceId,
      connectorId: options.config.connectorId,
      ...(options.config.ownershipGeneration === undefined
        ? {}
        : { ownershipGeneration: options.config.ownershipGeneration }),
    }
    const acknowledgements = new Map<
      string,
      {
        readonly record: ChatOperation.Record
        readonly result: ChatOperation.Result
      }
    >()
    const acknowledge = Effect.fn("CloudConnector.ChatDelivery.acknowledge")(
      function* (record: ChatOperation.Record, result: ChatOperation.Result) {
        yield* request("/api/persistence/chat/complete", ChatOperation.Record, {
          owner,
          workspaceId: options.workspaceId,
          id: record.request.id,
          connectionId: record.request.target.connectionId,
          reservationId: record.reservationId,
          result,
        })
        acknowledgements.delete(record.request.id)
      },
    )
    const deliver = Effect.fn("CloudConnector.ChatDelivery.deliver")(function* (
      record: ChatOperation.Record,
      connectionId: string,
    ) {
      if (record.phase !== "Pending") return
      if (
        record.request.target.workspaceId !== options.workspaceId ||
        record.request.target.connectionId !== connectionId
      )
        return yield* new ConnectorError({ reason: "InvalidResponse" })
      const reservationId = randomUUID()
      const reserved = yield* request(
        "/api/persistence/chat/reserve",
        ChatOperation.Reserved,
        {
          owner,
          workspaceId: options.workspaceId,
          id: record.request.id,
          connectionId,
          expectedRevision: record.revision,
          reservationId,
        },
      )
      if (reserved._tag !== "Granted") return
      if (
        reserved.record.phase !== "Reserved" ||
        reserved.record.reservationId !== reservationId ||
        JSON.stringify(reserved.record.request) !==
          JSON.stringify(record.request)
      )
        return yield* new ConnectorError({ reason: "InvalidResponse" })
      yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          // Own only reservations acquired here. A restart never settles someone else's send.
          acknowledgements.set(record.request.id, {
            record: reserved.record,
            result: unknown,
          })
          const sent = yield* Effect.exit(
            restore(
              dispatch(options.chats, reserved.record.request).pipe(
                Effect.flatMap(
                  Schema.decodeUnknownEffect(
                    ChatOperation.resultFor(record.request),
                  ),
                ),
                Effect.orElseSucceed(() =>
                  record.request.operation._tag === "fetchMessage" ||
                  record.request.operation._tag === "getThread" ||
                  record.request.operation._tag === "opener" ||
                  record.request.operation._tag === "history"
                    ? invalid
                    : unknown,
                ),
              ),
            ),
          )
          const result = Exit.isSuccess(sent) ? sent.value : unknown
          acknowledgements.set(record.request.id, {
            record: reserved.record,
            result,
          })
          yield* acknowledge(reserved.record, result)
        }),
      )
    })
    const flush = Effect.fn("CloudConnector.ChatDelivery.flush")(function* () {
      // A failed or lost completion acknowledgement retries this exact result, not the provider.
      for (const { record, result } of acknowledgements.values())
        yield* acknowledge(record, result)
      for (const connectionId of options.connections) {
        let after: string | undefined
        const cursors = new Set<string>()
        for (;;) {
          const page = yield* request(
            "/api/persistence/chat/deliveries",
            ChatOperation.Page,
            {
              owner,
              workspaceId: options.workspaceId,
              connectionId,
              phase: "Pending",
              limit: 10,
              ...(after === undefined ? {} : { after }),
            },
          )
          for (const record of page.items) yield* deliver(record, connectionId)
          if (page.next === null) break
          if (cursors.has(page.next))
            return yield* new ConnectorError({ reason: "InvalidResponse" })
          cursors.add(page.next)
          after = page.next
        }
      }
    }, mutex.withPermits(1))
    return { flush }
  },
)
