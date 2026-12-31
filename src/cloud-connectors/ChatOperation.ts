import { Match, Schema } from "effect"
import { ChatMessage, ChatThread, ChatUi } from "effect/chat"
import { ExecutionRef } from "../executor/Protocol.ts"

const Id = Schema.NonEmptyString.check(Schema.isMaxLength(256))
const Timestamp = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
export const maxResultBytes = 32_768
/** The hard limit for private attachment transport, independent of provider limits. */
export const maxMediaBytes = 26_214_400
/** Immutable content identity; no provider or public download URL crosses the boundary. */
export const MediaRef = Schema.Struct({
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  bytes: Schema.Int.check(
    Schema.isBetween({ minimum: 0, maximum: maxMediaBytes }),
  ),
})
export type MediaRef = typeof MediaRef.Type
export const File = Schema.Struct({
  name: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
  contentType: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
  media: MediaRef,
})
export const FileIndex = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 9 }),
)
const bounded = (maximum: number) =>
  Schema.makeFilter(
    (value: unknown) =>
      new TextEncoder().encode(JSON.stringify(value)).byteLength <= maximum,
  )
const Content = Schema.Struct({
  markdown: Schema.String.check(Schema.isMaxLength(8192)),
  actions: Schema.optionalKey(
    Schema.Array(ChatUi.Action).check(Schema.isMaxLength(25)),
  ),
})

/** The first provider operations needed by ordinary turns and progress. */
export const Operation = Schema.TaggedUnion({
  post: {
    ...Content.fields,
    replyTo: Schema.optionalKey(ChatMessage.ReplyTo),
    files: Schema.optionalKey(
      Schema.Array(File).check(
        Schema.isMaxLength(10),
        Schema.makeFilter(
          (files) =>
            files.reduce((sum, file) => sum + file.media.bytes, 0) <=
            maxMediaBytes,
        ),
      ),
    ),
  },
  edit: { messageId: Id, ...Content.fields },
  delete: { messageId: Id },
  fetchMessage: { messageId: Id },
  download: {
    threadId: Id,
    messageId: Id,
    attachmentId: Id,
    maxBytes: Schema.Int.check(
      Schema.isBetween({ minimum: 1, maximum: maxMediaBytes }),
    ),
  },
  getThread: {},
  opener: {},
  history: {
    direction: Schema.Literals(["backward", "forward"]),
    from: Schema.optionalKey(Id),
    limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 })),
  },
})
export type Operation = typeof Operation.Type

export const Target = Schema.Struct({
  workspaceId: Id,
  connectionId: Id,
  threadId: Id,
  actorId: Id,
})
export const Request = Schema.Struct({
  version: Schema.Literal(1),
  id: Id,
  execution: ExecutionRef,
  target: Target,
  operation: Operation,
}).check(bounded(16_384))
export type Request = typeof Request.Type

const Message = Schema.Struct({
  ...ChatMessage.ChatMessage.fields,
  timestamp: Timestamp,
})
const ThreadInfo = Schema.Struct({
  thread: ChatThread.ChatThread,
  kind: Schema.Literals(["direct", "channel", "thread"]),
  name: Schema.optionalKey(Schema.String),
  topic: Schema.optionalKey(Schema.String),
  parent: Schema.optionalKey(ChatThread.ChatThread),
  createdAt: Schema.optionalKey(Timestamp),
  raw: Schema.Json,
})
/** Only redacted provider classifications cross the boundary, never causes. */
export const Failure = Schema.TaggedStruct("Failed", {
  reason: Schema.Literals([
    "RateLimited",
    "Unsupported",
    "Transport",
    "PlatformUnavailable",
    "NoAdapter",
    "Unauthenticated",
    "Forbidden",
    "NotFound",
    "TooLarge",
    "InvalidRequest",
    "InvalidResponse",
    "Unknown",
  ]),
  retry: Schema.Literals(["retry", "uncertain", "denied"]),
  retryAfterMs: Schema.optionalKey(Timestamp),
})
export const Result = Schema.Union([
  Schema.TaggedStruct("post", {
    id: Id,
    thread: ChatThread.ChatThread,
    timestamp: Timestamp,
  }),
  Schema.TaggedStruct("edit", {}),
  Schema.TaggedStruct("delete", {}),
  Schema.TaggedStruct("fetchMessage", { message: Message }),
  Schema.TaggedStruct("download", { media: MediaRef }),
  Schema.TaggedStruct("getThread", { info: ThreadInfo }),
  Schema.TaggedStruct("opener", {
    message: Schema.NullOr(Message),
    parent: Schema.NullOr(ChatThread.ChatThread),
  }),
  Schema.TaggedStruct("history", {
    messages: Schema.Array(Message).check(Schema.isMaxLength(20)),
    next: Schema.NullOr(Id),
    parent: Schema.NullOr(ChatThread.ChatThread),
  }),
  Failure,
  Schema.TaggedStruct("Unknown", {}),
]).check(bounded(maxResultBytes))
export type Result = typeof Result.Type

/** A provider result cannot change the requested operation, message or conversation. */
export const resultFor = (request: Request) =>
  Result.check(
    Schema.makeFilter((result) => {
      const operation = request.operation
      const threadMatches = (thread: ChatThread.ChatThread) =>
        thread.platform === "discord" && thread.id === request.target.threadId
      return Match.value(result).pipe(
        Match.tags({
          Failed: () => true,
          Unknown: () => true,
          post: (value) =>
            operation._tag === "post" && threadMatches(value.thread),
          edit: () => operation._tag === "edit",
          delete: () => operation._tag === "delete",
          fetchMessage: (value) =>
            operation._tag === "fetchMessage" &&
            value.message.id === operation.messageId &&
            threadMatches(value.message.thread),
          download: (value) =>
            operation._tag === "download" &&
            value.media.bytes <= operation.maxBytes,
          getThread: (value) =>
            operation._tag === "getThread" && threadMatches(value.info.thread),
          opener: (value) =>
            operation._tag === "opener" &&
            (value.message === null ||
              (value.message.id === request.target.threadId &&
                (threadMatches(value.message.thread) ||
                  (value.parent !== null &&
                    value.message.thread.platform === "discord" &&
                    value.parent.platform === "discord" &&
                    value.message.thread.id === value.parent.id)))),
          history: (value) =>
            operation._tag === "history" &&
            value.messages.length <= operation.limit &&
            new Set(value.messages.map((message) => message.id)).size ===
              value.messages.length &&
            value.messages.every(
              (message) =>
                message.id !== operation.from &&
                (threadMatches(message.thread) ||
                  (value.parent !== null &&
                    value.parent.platform === "discord" &&
                    message.thread.platform === "discord" &&
                    message.thread.id === value.parent.id &&
                    message.id === request.target.threadId)),
            ) &&
            (value.next === null ||
              (value.messages.length > 0 &&
                value.next === value.messages.at(-1)?.id)),
        }),
        Match.exhaustive,
      )
    }),
  )

export const Record = Schema.Struct({
  request: Request,
  phase: Schema.Literals([
    "Pending",
    "Reserved",
    "Succeeded",
    "Failed",
    "Unknown",
  ]),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  reservationId: Schema.NullOr(Id),
  result: Schema.NullOr(Result),
}).check(
  Schema.makeFilter((record) => {
    if (record.phase === "Pending")
      return record.reservationId === null && record.result === null
    if (record.reservationId === null) return false
    if (record.phase === "Reserved") return record.result === null
    if (
      record.result === null ||
      !Schema.is(resultFor(record.request))(record.result)
    )
      return false
    if (record.result._tag === "Unknown") return record.phase === "Unknown"
    if (record.result._tag === "Failed") return record.phase === "Failed"
    return record.phase === "Succeeded"
  }),
)
export type Record = typeof Record.Type
export const Address = Schema.Struct({ workspaceId: Id, id: Id })
export const Get = Schema.Struct({ ...Address.fields, execution: ExecutionRef })
/** Bytes are staged before enqueue; only a reserved connector can fetch them. */
export const PostUpload = Schema.Struct({
  id: Id,
  execution: ExecutionRef,
  target: Target,
  index: FileIndex,
  file: File,
})
export const PostContent = Schema.Struct({
  ...Address.fields,
  connectionId: Id,
  reservationId: Id,
  index: FileIndex,
})
export const List = Schema.Struct({
  workspaceId: Id,
  connectionId: Id,
  phase: Schema.Literals(["Pending", "Reserved"]),
  after: Schema.optionalKey(Id),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 })),
})
export const Page = Schema.Struct({
  items: Schema.Array(Record).check(Schema.isMaxLength(20)),
  next: Schema.NullOr(Id),
})
export const Reserve = Schema.Struct({
  ...Address.fields,
  connectionId: Id,
  expectedRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  reservationId: Id,
})
export const Reserved = Schema.TaggedUnion({
  Granted: { record: Record },
  Unavailable: { record: Record },
})
export const Complete = Schema.Struct({
  ...Address.fields,
  connectionId: Id,
  reservationId: Id,
  result: Result,
})
