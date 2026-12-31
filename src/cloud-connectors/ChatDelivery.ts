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
import {
  Chat,
  type ChatAdapter,
  ChatError,
  type ChatMessage,
  ChatThread,
} from "effect/chat"
import type { Chats } from "../daemon/Chats.ts"
import type { Config } from "../executor/Config.ts"
import * as ChatMedia from "./ChatMedia.ts"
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
    upload: (
      content: Uint8Array,
    ) => Effect.Effect<ChatOperation.MediaRef, ConnectorError>,
    files: ReadonlyArray<ChatAdapter.File>,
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
            files,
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
      Match.tag("download", (operation) =>
        Effect.gen(function* () {
          const denied: ChatOperation.Result = {
            _tag: "Failed",
            reason: "InvalidRequest",
            retry: "denied",
          }
          const attachmentIds = operation.attachmentId.split("/")
          if (
            attachmentIds.length !== 2 ||
            attachmentIds[0] !== operation.messageId ||
            !attachmentIds[1]
          )
            return denied
          if (operation.threadId !== thread.id) {
            if (operation.messageId !== thread.id) return denied
            const info = yield* chat.getThread(thread)
            if (
              info.thread.platform !== "discord" ||
              info.thread.id !== thread.id ||
              info.parent?.platform !== "discord" ||
              info.parent.id !== operation.threadId
            )
              return denied
          }
          const source = ChatThread.make("discord", operation.threadId)
          const message = yield* chat.fetchMessage(source, operation.messageId)
          if (
            message.id !== operation.messageId ||
            message.thread.platform !== "discord" ||
            message.thread.id !== source.id
          )
            return invalid
          const attachment = message.attachments.find(
            (item) => item.id === operation.attachmentId,
          )
          if (attachment === undefined) return invalid
          const tooLarge = new ChatError.ChatError({
            platform: "discord",
            op: "download",
            reason: new ChatError.TooLarge({ subject: "files" }),
          })
          if (
            attachment.size !== undefined &&
            attachment.size > operation.maxBytes
          )
            return yield* tooLarge
          const chunks: Array<Uint8Array> = []
          let received = 0
          yield* chat
            .download(source, attachment, { maxBytes: operation.maxBytes })
            .pipe(
              Stream.runForEach((chunk) => {
                received += chunk.byteLength
                if (received > operation.maxBytes) return Effect.fail(tooLarge)
                chunks.push(chunk)
                return Effect.void
              }),
            )
          const content = new Uint8Array(received)
          let offset = 0
          for (const chunk of chunks) {
            content.set(chunk, offset)
            offset += chunk.byteLength
          }
          return yield* upload(content).pipe(
            Effect.map((media) => ({ _tag: "download" as const, media })),
            Effect.orElseSucceed(() => invalid),
          )
        }).pipe(
          Effect.catchIf(
            (error) => error.retry === "uncertain",
            () => Effect.succeed(invalid),
          ),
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
    readonly config: ScopedConfig | Config
    readonly workspaceId: string
    readonly connections: ReadonlyArray<string>
    readonly chats: Pick<Chats["Service"], "get">
  }) {
    const request = yield* makeRequest(options.config)
    const upload = yield* ChatMedia.make(options.config)
    const read = yield* ChatMedia.makeReader(options.config)
    const mutex = yield* Semaphore.make(1)
    const owner = {
      workspaceId: options.workspaceId,
      connectorId:
        "clientId" in options.config
          ? options.config.connectorId
          : options.config.machineId,
      ...(!("ownershipGeneration" in options.config) ||
      options.config.ownershipGeneration === undefined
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
      const fallback =
        record.request.operation._tag === "download" ? invalid : unknown
      yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const operation = reserved.record.request.operation
          const files: Array<ChatAdapter.File> = []
          if (operation._tag === "post" && operation.files !== undefined) {
            // Until preparation finishes, no provider side effect is possible.
            acknowledgements.set(record.request.id, {
              record: reserved.record,
              result: invalid,
            })
            const prepared = yield* Effect.exit(
              restore(
                Effect.forEach(operation.files, (file, index) =>
                  read(reserved.record, index).pipe(
                    Effect.map((content) => ({
                      name: file.name,
                      contentType: file.contentType,
                      content,
                    })),
                  ),
                ),
              ),
            )
            if (Exit.isFailure(prepared)) {
              yield* acknowledge(reserved.record, invalid)
              return
            }
            files.push(...prepared.value)
          }
          // Own only reservations acquired here. A restart never settles someone else's send.
          acknowledgements.set(record.request.id, {
            record: reserved.record,
            result: fallback,
          })
          const sent = yield* Effect.exit(
            restore(
              dispatch(
                options.chats,
                reserved.record.request,
                (content) => upload(reserved.record, content),
                files,
              ).pipe(
                Effect.flatMap(
                  Schema.decodeUnknownEffect(
                    ChatOperation.resultFor(record.request),
                  ),
                ),
                Effect.orElseSucceed(() =>
                  record.request.operation._tag === "fetchMessage" ||
                  record.request.operation._tag === "getThread" ||
                  record.request.operation._tag === "opener" ||
                  record.request.operation._tag === "download" ||
                  record.request.operation._tag === "history"
                    ? invalid
                    : unknown,
                ),
              ),
            ),
          )
          const result = Exit.isSuccess(sent) ? sent.value : fallback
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
