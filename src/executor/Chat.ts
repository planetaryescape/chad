import { createHash, randomUUID } from "node:crypto"
import {
  DateTime,
  Duration,
  Effect,
  Match,
  Option,
  Schema,
  Stream,
} from "effect"
import { ChatError, ChatMessage, type ChatThread } from "effect/chat"
import * as Operation from "../cloud-connectors/ChatOperation.ts"
import type { ChatService } from "../daemon/Chats.ts"
import * as ChatMedia from "./ChatMedia.ts"
import * as ChatOperations from "./ChatOperations.ts"
import type { Config } from "./Config.ts"
import type { CloudError, ExecutionRef } from "./Protocol.ts"

/** Read operations needed before the native turn session exists. */
export type Reads = Pick<
  ChatService,
  "fetchMessage" | "getThread" | "opener" | "history" | "download"
>
const Message = Schema.Struct({
  ...ChatMessage.ChatMessage.fields,
  timestamp: Schema.DateTimeUtcFromMillis,
})

const error = (op: string, reason: ChatError.ChatErrorReason) =>
  new ChatError.ChatError({ platform: "discord", op, reason })

const cloudError = (op: string, failure: CloudError) =>
  error(
    op,
    Match.value(failure.reason).pipe(
      Match.when("InvalidInput", () => new ChatError.InvalidRequest({})),
      Match.when("InvalidResponse", () => new ChatError.InvalidResponse({})),
      Match.when("WrongExecution", () => new ChatError.Forbidden({})),
      Match.whenOr(
        "Transport",
        "Rejected",
        "Unresolved",
        "CapabilityUnavailable",
        "LocalExecution",
        "LockHeld",
        "RecoveryState",
        () => new ChatError.Unknown({ detail: "cloud_read_unresolved" }),
      ),
      Match.exhaustive,
    ),
  )

const providerError = (
  op: Operation.Operation["_tag"],
  failure: typeof Operation.Failure.Type,
) => {
  if (failure.retry === "uncertain")
    return error(
      op,
      new ChatError.Unknown({ detail: "provider_read_unresolved" }),
    )
  return error(
    op,
    Match.value(failure.reason).pipe(
      Match.when(
        "RateLimited",
        () =>
          new ChatError.RateLimited(
            failure.retryAfterMs === undefined
              ? {}
              : { retryAfter: Duration.millis(failure.retryAfterMs) },
          ),
      ),
      Match.when("Unsupported", () =>
        op === "post"
          ? new ChatError.Unknown({ detail: "provider_operation_unsupported" })
          : new ChatError.Unsupported({ capability: op }),
      ),
      Match.when(
        "Transport",
        () => new ChatError.Transport({ retry: failure.retry }),
      ),
      Match.when(
        "PlatformUnavailable",
        () => new ChatError.PlatformUnavailable({ retry: failure.retry }),
      ),
      Match.when("NoAdapter", () => new ChatError.NoAdapter({})),
      Match.when("Unauthenticated", () => new ChatError.Unauthenticated({})),
      Match.when("Forbidden", () => new ChatError.Forbidden({})),
      Match.when("NotFound", () => new ChatError.NotFound({})),
      Match.when(
        "TooLarge",
        () => new ChatError.TooLarge({ subject: "files" }),
      ),
      Match.when("InvalidRequest", () => new ChatError.InvalidRequest({})),
      Match.when("InvalidResponse", () => new ChatError.InvalidResponse({})),
      Match.when("Unknown", () => new ChatError.Unknown({})),
      Match.exhaustive,
    ),
  )
}

/** Captures durable transports; unsupported operations never fall back to a local provider. */
export const make = Effect.fn("CloudExecutor.Chat.make")(function* (
  config: Config,
) {
  const run = yield* ChatOperations.make(config)
  const media = yield* ChatMedia.make(config)
  const upload = yield* ChatMedia.makePostUpload(config)
  return (
    execution: ExecutionRef,
    target: typeof Operation.Target.Type,
    beforeAction: Effect.Effect<void, CloudError>,
  ): ChatService => {
    const submit = Effect.fn("CloudExecutor.Chat.submit")(function* (
      thread: ChatThread.ChatThread,
      operation: Operation.Operation,
      files: ReadonlyArray<Uint8Array> = [],
    ) {
      const op = operation._tag
      yield* beforeAction.pipe(
        Effect.mapError((cause) => cloudError(op, cause)),
      )
      if (
        thread.platform !== "discord" ||
        (thread.id !== target.threadId &&
          !(op === "download" && operation.messageId === target.threadId))
      )
        return yield* error(op, new ChatError.Forbidden({}))
      // The immutable request is allocated outside the client's transport retries.
      const id = yield* Effect.sync(randomUUID)
      const request = yield* Schema.decodeEffect(Operation.Request)({
        version: 1,
        id,
        execution,
        target,
        operation,
      }).pipe(
        Effect.mapError(() => error(op, new ChatError.InvalidRequest({}))),
      )
      if (request.operation._tag === "post") {
        for (const [index, file] of (request.operation.files ?? []).entries()) {
          const content = files[index]
          if (content === undefined)
            return yield* error(op, new ChatError.InvalidRequest({}))
          yield* beforeAction.pipe(
            Effect.mapError((cause) => cloudError(op, cause)),
          )
          yield* upload({ id, execution, target, index, file }, content).pipe(
            Effect.mapError((cause) => {
              if (cause.reason === "WrongExecution" || cause.status === 403)
                return error(op, new ChatError.Forbidden({}))
              if (cause.reason === "InvalidInput")
                return error(op, new ChatError.InvalidRequest({}))
              if (cause.reason === "InvalidResponse")
                return error(op, new ChatError.InvalidResponse({}))
              // No send intent exists yet, so a staging failure cannot mean "possibly sent".
              return error(op, new ChatError.Transport({ retry: "denied" }))
            }),
          )
        }
        yield* beforeAction.pipe(
          Effect.mapError((cause) => cloudError(op, cause)),
        )
      }
      const result = yield* run(request).pipe(
        Effect.mapError((cause) => cloudError(op, cause)),
      )
      const value = yield* Match.value(result).pipe(
        Match.tag("Failed", (failure) =>
          Effect.fail(providerError(op, failure)),
        ),
        Match.tag("Unknown", () =>
          Effect.fail(error(op, new ChatError.Unknown({}))),
        ),
        Match.tag(
          "post",
          "edit",
          "delete",
          "fetchMessage",
          "getThread",
          "opener",
          "history",
          "download",
          (value) => Effect.succeed(value),
        ),
        Match.exhaustive,
      )
      return { id, value }
    })
    const invalid = (op: string) => error(op, new ChatError.InvalidResponse({}))
    const message = (op: keyof Reads, value: typeof Message.Encoded) =>
      Schema.decodeEffect(Message)(value).pipe(
        Effect.mapError(() => invalid(op)),
      )

    const unsupported = (op: string, capability: ChatError.Capability) =>
      Effect.fail(error(op, new ChatError.Unsupported({ capability })))

    return {
      post: Effect.fn("CloudExecutor.Chat.post")(function* (thread, content) {
        if (
          (content.files?.length ?? 0) > 10 ||
          (content.files ?? []).reduce(
            (sum, file) => sum + file.content.byteLength,
            0,
          ) > Operation.maxMediaBytes
        )
          return yield* error(
            "post",
            new ChatError.TooLarge({ subject: "files" }),
          )
        // Keep bytes stable across asynchronous uploads and retries, even if the caller reuses its buffer.
        const files = content.files?.map((file) => ({
          ...file,
          content: new Uint8Array(file.content),
        }))
        const { value } = yield* submit(
          thread,
          {
            _tag: "post",
            markdown: content.markdown,
            ...(files === undefined
              ? {}
              : {
                  files: files.map((file) => ({
                    name: file.name,
                    contentType: file.contentType,
                    media: {
                      bytes: file.content.byteLength,
                      sha256: createHash("sha256")
                        .update(file.content)
                        .digest("hex"),
                    },
                  })),
                }),
            ...(content.actions === undefined
              ? {}
              : { actions: content.actions }),
            ...(content.replyTo === undefined
              ? {}
              : { replyTo: content.replyTo }),
          },
          files?.map((file) => file.content),
        )
        if (value._tag !== "post") return yield* invalid("post")
        return {
          id: value.id,
          thread: value.thread,
          timestamp: DateTime.makeUnsafe(value.timestamp),
        }
      }),
      edit: Effect.fn("CloudExecutor.Chat.edit")(
        function* (thread, messageId, content) {
          const { value } = yield* submit(thread, {
            _tag: "edit",
            messageId,
            markdown: content.markdown,
            ...(content.actions === undefined
              ? {}
              : { actions: content.actions }),
          })
          if (value._tag !== "edit") return yield* invalid("edit")
        },
      ),
      delete: Effect.fn("CloudExecutor.Chat.delete")(
        function* (thread, messageId) {
          const { value } = yield* submit(thread, { _tag: "delete", messageId })
          if (value._tag !== "delete") return yield* invalid("delete")
        },
      ),
      // These are relay limits, deliberately narrower than the provider's capabilities.
      descriptor: (platform) =>
        platform !== "discord"
          ? Effect.fail(error("descriptor", new ChatError.NoAdapter({})))
          : Effect.succeed({
              platform,
              capabilities: new Set([
                "edit",
                "delete",
                "fetchMessage",
                "history",
                "download",
                "replyTo",
                "getThread",
                "opener",
                "buttons",
                "selects",
                "files",
              ] as const),
              measure: (markdown: string) => markdown.length,
              limits: {
                messageLength: 2000,
                filesPerMessage: 10,
                uploadBytes: Operation.maxMediaBytes,
                minWriteInterval: Duration.millis(1500),
                actionsPerMessage: 25,
                actionDataLength: 100,
              },
            }),
      startThread: () => unsupported("startThread", "startThread"),
      getUser: () => unsupported("getUser", "getUser"),
      followUp: () => unsupported("followUp", "commands"),
      fetchMessage: Effect.fn("CloudExecutor.Chat.fetchMessage")(
        function* (thread, messageId) {
          const { value } = yield* submit(thread, {
            _tag: "fetchMessage",
            messageId,
          })
          if (value._tag !== "fetchMessage")
            return yield* invalid("fetchMessage")
          return yield* message("fetchMessage", value.message)
        },
      ),
      getThread: Effect.fn("CloudExecutor.Chat.getThread")(function* (thread) {
        const { value } = yield* submit(thread, { _tag: "getThread" })
        if (value._tag !== "getThread") return yield* invalid("getThread")
        return {
          ...value.info,
          createdAt:
            value.info.createdAt === undefined
              ? undefined
              : yield* Schema.decodeEffect(Schema.DateTimeUtcFromMillis)(
                  value.info.createdAt,
                ).pipe(Effect.mapError(() => invalid("getThread"))),
        }
      }),
      opener: Effect.fn("CloudExecutor.Chat.opener")(function* (thread) {
        const { value } = yield* submit(thread, { _tag: "opener" })
        if (value._tag !== "opener") return yield* invalid("opener")
        return value.message === null
          ? Option.none()
          : Option.some(yield* message("opener", value.message))
      }),
      history: (thread, options) =>
        Stream.suspend(() => {
          const seen = new Set<string>()
          if (options.from !== undefined) seen.add(options.from)
          return Stream.paginate(
            options.from,
            Effect.fnUntraced(function* (from) {
              const { value } = yield* submit(thread, {
                _tag: "history",
                direction: options.direction,
                ...(from === undefined ? {} : { from }),
                limit: 20,
              })
              if (value._tag !== "history") return yield* invalid("history")
              if (value.next !== null) {
                if (seen.has(value.next)) return yield* invalid("history")
                seen.add(value.next)
              }
              const messages = yield* Effect.forEach(value.messages, (value) =>
                message("history", value),
              )
              return [messages, Option.fromNullishOr(value.next)] as const
            }),
          )
        }),
      download: (thread, attachment, options) =>
        Stream.fromEffect(
          Effect.gen(function* () {
            const parts = attachment.id.split("/")
            if (
              parts.length !== 2 ||
              !parts[0] ||
              !parts[1] ||
              !Number.isSafeInteger(options.maxBytes) ||
              options.maxBytes < 1
            )
              return yield* error("download", new ChatError.InvalidRequest({}))
            const { id, value } = yield* submit(thread, {
              _tag: "download",
              threadId: thread.id,
              messageId: parts[0],
              attachmentId: attachment.id,
              maxBytes: Math.min(options.maxBytes, Operation.maxMediaBytes),
            })
            if (value._tag !== "download") return yield* invalid("download")
            yield* beforeAction.pipe(
              Effect.mapError((cause) => cloudError("download", cause)),
            )
            return yield* media(
              { workspaceId: target.workspaceId, id, execution },
              value.media,
            ).pipe(Effect.mapError((cause) => cloudError("download", cause)))
          }),
        ),
    }
  }
})
