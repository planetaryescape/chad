import { createHash } from "node:crypto"
import { and, eq, gt, sql, type SQL } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Context, Effect, Layer, Match, Schema } from "effect"
import { ChatMessage, ChatThread, ChatUi } from "effect/chat"
import { canonicalJson } from "../../../src/shared/HistoryCodec.ts"
import {
  connectionPolicies,
  connectionReceipts,
} from "../connections/schema.ts"
import { ExecutionRef } from "../execution/Protocol.ts"
import {
  attempts,
  controls,
  machines,
  requests,
  sessions,
} from "../execution/Tables.ts"
import { D1Binding } from "../storage/D1.ts"
import { ChatMediaStorage, Media, maxBytes } from "./ChatMediaStorage.ts"
import { ConnectionOwner, ownedBy } from "./ConnectionStore.ts"
import * as M from "./Model.ts"
import { producerAllowed } from "./Notices.ts"
import { chatOperations as records, connectionRecords } from "./schema.ts"

// JSON wire contract mirrored by the independently installed native package.
const bounded = (maximum: number) =>
  Schema.makeFilter(
    (value: unknown) =>
      new TextEncoder().encode(JSON.stringify(value)).byteLength <= maximum,
  )
const Timestamp = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const File = Schema.Struct({
  name: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
  contentType: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
  media: Media,
})
const FileIndex = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 9 }))
const Content = Schema.Struct({
  markdown: Schema.String.check(Schema.isMaxLength(8192)),
  actions: Schema.optionalKey(
    Schema.Array(ChatUi.Action).check(Schema.isMaxLength(25)),
  ),
})
export const Operation = Schema.TaggedUnion({
  post: {
    ...Content.fields,
    replyTo: Schema.optionalKey(ChatMessage.ReplyTo),
    files: Schema.optionalKey(
      Schema.Array(File).check(
        Schema.isMaxLength(10),
        Schema.makeFilter(
          (files) =>
            files.reduce((sum, file) => sum + file.media.bytes, 0) <= maxBytes,
        ),
      ),
    ),
  },
  edit: { messageId: M.Identifier, ...Content.fields },
  delete: { messageId: M.Identifier },
  fetchMessage: { messageId: M.Identifier },
  getThread: {},
  opener: {},
  download: {
    threadId: M.Identifier,
    messageId: M.Identifier,
    attachmentId: M.Identifier,
    maxBytes: Schema.Int.check(
      Schema.isBetween({ minimum: 1, maximum: maxBytes }),
    ),
  },
  history: {
    direction: Schema.Literals(["backward", "forward"]),
    from: Schema.optionalKey(M.Identifier),
    limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 })),
  },
})
export const Target = Schema.Struct({
  workspaceId: M.Identifier,
  connectionId: M.Identifier,
  threadId: M.Identifier,
  actorId: M.Identifier,
})
export const Request = Schema.Struct({
  version: Schema.Literal(1),
  id: M.Identifier,
  execution: ExecutionRef,
  target: Target,
  operation: Operation,
}).check(bounded(16_384))
export type Request = typeof Request.Type
const Message = Schema.Struct({
  ...ChatMessage.ChatMessage.fields,
  timestamp: Timestamp,
})
export const Result = Schema.Union([
  Schema.TaggedStruct("post", {
    id: M.Identifier,
    thread: ChatThread.ChatThread,
    timestamp: Timestamp,
  }),
  Schema.TaggedStruct("edit", {}),
  Schema.TaggedStruct("delete", {}),
  Schema.TaggedStruct("fetchMessage", { message: Message }),
  Schema.TaggedStruct("getThread", {
    info: Schema.Struct({
      thread: ChatThread.ChatThread,
      kind: Schema.Literals(["direct", "channel", "thread"]),
      name: Schema.optionalKey(Schema.String),
      topic: Schema.optionalKey(Schema.String),
      parent: Schema.optionalKey(ChatThread.ChatThread),
      createdAt: Schema.optionalKey(Timestamp),
      raw: Schema.Json,
    }),
  }),
  Schema.TaggedStruct("download", { media: Media }),
  Schema.TaggedStruct("opener", {
    message: Schema.NullOr(Message),
    parent: Schema.NullOr(ChatThread.ChatThread),
  }),
  Schema.TaggedStruct("history", {
    messages: Schema.Array(Message).check(Schema.isMaxLength(20)),
    next: Schema.NullOr(M.Identifier),
    parent: Schema.NullOr(ChatThread.ChatThread),
  }),
  Schema.TaggedStruct("Failed", {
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
  }),
  Schema.TaggedStruct("Unknown", {}),
]).check(bounded(32_768))
export type Result = typeof Result.Type
export const Record = Schema.Struct({
  request: Request,
  phase: Schema.Literals([
    "Pending",
    "Reserved",
    "Succeeded",
    "Failed",
    "Unknown",
  ]),
  revision: M.StoredRevision,
  reservationId: Schema.NullOr(M.Identifier),
  result: Schema.NullOr(Result),
})
export type Record = typeof Record.Type
const Address = Schema.Struct({ workspaceId: M.Identifier, id: M.Identifier })
export const Get = Schema.Struct({ ...Address.fields, execution: ExecutionRef })
export const List = Schema.Struct({
  workspaceId: M.Identifier,
  connectionId: M.Identifier,
  phase: Schema.Literals(["Pending", "Reserved"]),
  after: Schema.optionalKey(M.Identifier),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 })),
})
export const Reserve = Schema.Struct({
  ...Address.fields,
  connectionId: M.Identifier,
  expectedRevision: M.StoredRevision,
  reservationId: M.Identifier,
})
export type Reservation =
  | { readonly _tag: "Granted"; readonly record: Record }
  | { readonly _tag: "Unavailable"; readonly record: Record }
export const Complete = Schema.Struct({
  ...Address.fields,
  connectionId: M.Identifier,
  reservationId: M.Identifier,
  result: Result,
})
export const MediaUpload = Schema.Struct({
  ...Address.fields,
  connectionId: M.Identifier,
  reservationId: M.Identifier,
  media: Media,
})
export const PostUpload = Schema.Struct({
  id: M.Identifier,
  execution: ExecutionRef,
  target: Target,
  index: FileIndex,
  file: File,
})
export const PostContent = Schema.Struct({
  ...Address.fields,
  connectionId: M.Identifier,
  reservationId: M.Identifier,
  index: FileIndex,
})

export class ChatOperations extends Context.Service<
  ChatOperations,
  {
    readonly enqueue: (
      machineId: string,
      input: Request,
    ) => Effect.Effect<Record, M.PersistenceError>
    readonly get: (
      machineId: string,
      input: typeof Get.Type,
    ) => Effect.Effect<Record, M.PersistenceError>
    readonly deliveries: (
      owner: ConnectionOwner,
      input: typeof List.Type,
    ) => Effect.Effect<
      {
        readonly items: ReadonlyArray<Record>
        readonly next: string | null
      },
      M.PersistenceError
    >
    readonly reserve: (
      owner: ConnectionOwner,
      input: typeof Reserve.Type,
    ) => Effect.Effect<Reservation, M.PersistenceError>
    readonly complete: (
      owner: ConnectionOwner,
      input: typeof Complete.Type,
    ) => Effect.Effect<Record, M.PersistenceError>
    readonly uploadMedia: (
      owner: ConnectionOwner,
      input: typeof MediaUpload.Type,
      body: ReadableStream<Uint8Array>,
    ) => Effect.Effect<Media, M.PersistenceError>
    readonly mediaContent: (
      machineId: string,
      input: typeof Get.Type,
    ) => Effect.Effect<
      { readonly body: ReadableStream<Uint8Array>; readonly media: Media },
      M.PersistenceError
    >
    readonly uploadPost: (
      machineId: string,
      input: typeof PostUpload.Type,
      body: ReadableStream<Uint8Array>,
    ) => Effect.Effect<Media, M.PersistenceError>
    readonly postContent: (
      owner: ConnectionOwner,
      input: typeof PostContent.Type,
    ) => Effect.Effect<
      { readonly body: ReadableStream<Uint8Array>; readonly media: Media },
      M.PersistenceError
    >
  }
>()("chad/cloud/persistence/ChatOperations") {}

const failure = (reason: M.PersistenceError["reason"]) =>
  new M.PersistenceError({ reason })
const postMediaAddress = (
  input: Pick<Request, "id" | "execution" | "target">,
  index: number,
  media: Media,
) => ({
  workspaceId: input.target.workspaceId,
  id: input.id,
  reservationId:
    "post:" +
    createHash("sha256")
      .update(
        canonicalJson({
          execution: input.execution,
          target: input.target,
          index,
        }),
      )
      .digest("hex"),
  media,
})
const phase = (result: Result): Record["phase"] => {
  if (result._tag === "Unknown") return "Unknown"
  if (result._tag === "Failed") return "Failed"
  return "Succeeded"
}
const sameThread = (
  thread: typeof ChatThread.ChatThread.Type,
  request: Request,
) => thread.platform === "discord" && thread.id === request.target.threadId
const matches = (request: Request, result: Result) => {
  const operation = request.operation
  return Match.value(result).pipe(
    Match.tags({
      Failed: () => true,
      Unknown: () => true,
      post: (value) =>
        operation._tag === "post" && sameThread(value.thread, request),
      edit: () => operation._tag === "edit",
      delete: () => operation._tag === "delete",
      fetchMessage: (value) =>
        operation._tag === "fetchMessage" &&
        value.message.id === operation.messageId &&
        sameThread(value.message.thread, request),
      getThread: (value) =>
        operation._tag === "getThread" &&
        sameThread(value.info.thread, request),
      download: (value) =>
        operation._tag === "download" &&
        value.media.bytes <= operation.maxBytes,
      opener: (value) =>
        operation._tag === "opener" &&
        (value.message === null ||
          (value.message.id === request.target.threadId &&
            (sameThread(value.message.thread, request) ||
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
            (sameThread(message.thread, request) ||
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
}

// Request rows, timer mappings and connection receipts prove admitted intake.
// A control alone does not: executors can also submit those themselves.
const permitted = (request: SQL) => {
  const field = (path: string) => sql`json_extract(${request}, ${path})`
  const workspaceId = field("$.target.workspaceId")
  const connectionId = field("$.target.connectionId")
  const threadId = field("$.target.threadId")
  const actorId = field("$.target.actorId")
  const machineId = field("$.execution.machine.machineId")
  return sql`${producerAllowed({ workspaceId, machineId }, connectionId)}
    AND EXISTS (SELECT 1 FROM ${connectionPolicies}, json_each(${connectionPolicies.actorIds})
      WHERE ${connectionPolicies.workspaceId} = ${workspaceId}
        AND ${connectionPolicies.connectionId} = ${connectionId} AND json_each.value = ${actorId})
    AND EXISTS (SELECT 1 FROM ${attempts}
      JOIN ${sessions} ON ${sessions.sessionId} = ${attempts.sessionId}
      JOIN ${machines} ON ${machines.machineId} = ${attempts.machineId}
      JOIN ${requests} ON ${requests.requestKey} = ${attempts.requestKey}
      JOIN ${connectionRecords} ON ${connectionRecords.workspaceId} = ${workspaceId}
        AND ${connectionRecords.connectionId} = ${connectionId}
        AND ${connectionRecords.shardId} = 'timer-target/' || ${sessions.threadId}
      WHERE ${attempts.attemptId} = ${field("$.execution.attemptId")}
        AND ${attempts.sessionId} = ${field("$.execution.sessionId")}
        AND ${attempts.requestKey} = ${field("$.execution.requestKey")}
        AND ${attempts.turnId} = ${field("$.execution.turnId")}
        AND ${attempts.machineId} = ${machineId}
        AND ${attempts.incarnationId} = ${field("$.execution.machine.incarnationId")}
        AND ${machines.incarnationId} = ${attempts.incarnationId} AND ${machines.revoked} = 0
        AND ${sessions.machineId} = ${machineId} AND ${sessions.ended} = 0
        AND ${attempts.state} = 'Running'
        AND json_extract(${connectionRecords.resume}, '$._tag') = 'Json'
        AND json_extract(${connectionRecords.resume}, '$.content.version') = 1
        AND json_extract(${connectionRecords.resume}, '$.content.canonicalThreadId') = ${sessions.threadId}
        AND json_extract(${connectionRecords.resume}, '$.content.target.workspaceId') = ${workspaceId}
        AND json_extract(${connectionRecords.resume}, '$.content.target.connectionId') = ${connectionId}
        AND json_extract(${connectionRecords.resume}, '$.content.target.threadId') = ${threadId}
        AND ((json_extract(${requests.payload}, '$._tag') = 'Message'
          AND json_extract(${requests.payload}, '$.metadata._tag') = 'ChatSource'
          AND json_extract(${requests.payload}, '$.metadata.version') = 1
          AND json_extract(${requests.payload}, '$.metadata.connection') = ${connectionId}
          AND json_extract(${requests.payload}, '$.metadata.threadId') = ${threadId}
          AND json_extract(${requests.payload}, '$.metadata.actorId') = ${actorId})
        OR EXISTS (SELECT 1 FROM ${controls}
          JOIN ${connectionReceipts} ON ${connectionReceipts.requestKey} = ${controls.operationId}
          WHERE ${controls.attemptId} = ${attempts.attemptId}
            AND ${controls.sessionId} = ${attempts.sessionId}
            AND json_extract(${connectionReceipts.receipt}, '$._tag') = 'Steered'
            AND json_extract(${connectionReceipts.receipt}, '$.control.execution.attemptId') = ${attempts.attemptId}
            AND json_extract(${connectionReceipts.receipt}, '$.control.control._tag') = 'Steer'
            AND json_extract(${connectionReceipts.receipt}, '$.control.control.metadata._tag') = 'ChatSource'
            AND json_extract(${connectionReceipts.receipt}, '$.control.control.metadata.version') = 1
            AND json_extract(${connectionReceipts.receipt}, '$.control.control.metadata.platform') = 'discord'
            AND json_extract(${connectionReceipts.receipt}, '$.control.control.metadata.connection') = ${connectionId}
            AND json_extract(${connectionReceipts.receipt}, '$.control.control.metadata.threadId') = ${threadId}
            AND json_extract(${connectionReceipts.receipt}, '$.control.control.metadata.actorId') = ${actorId})
        OR (json_extract(${requests.payload}, '$._tag') = 'Plugin'
          AND json_extract(${connectionRecords.resume}, '$.content.target.actorId') = ${actorId})))`
}

const parseRow = Effect.fn("ChatOperations.parseRow")(function* (
  row: typeof records.$inferSelect,
) {
  const record = yield* M.decode(
    Record,
    {
      request: yield* M.readJson(Request, row.request),
      phase: row.phase,
      revision: row.revision,
      reservationId: row.reservationId,
      result:
        row.result === null ? null : yield* M.readJson(Result, row.result),
    },
    "corrupt_store",
  )
  const pending = record.phase === "Pending"
  if (
    record.request.id !== row.id ||
    record.request.target.workspaceId !== row.workspaceId ||
    record.request.target.connectionId !== row.connectionId ||
    pending !== (record.reservationId === null) ||
    pending !== (row.connectorId === null) ||
    pending !== (row.ownershipGeneration === null) ||
    (record.result === null
      ? !["Pending", "Reserved"].includes(record.phase)
      : phase(record.result) !== record.phase ||
        !matches(record.request, record.result))
  )
    return yield* failure("corrupt_store")
  return record
})

export const layer = Layer.effect(
  ChatOperations,
  Effect.gen(function* () {
    const db = drizzle(yield* D1Binding)
    const media = yield* ChatMediaStorage
    const address = (input: typeof Address.Type) =>
      and(eq(records.workspaceId, input.workspaceId), eq(records.id, input.id))
    const get = Effect.fn("ChatOperations.get")(function* (
      machineId: string,
      raw: typeof Get.Type,
    ) {
      const input = yield* M.decode(Get, raw)
      if (machineId !== input.execution.machine.machineId)
        return yield* failure("forbidden")
      const rows = yield* M.query(() =>
        db
          .select()
          .from(records)
          .where(
            and(
              address(input),
              sql`json_extract(${records.request}, '$.execution') = ${canonicalJson(input.execution)}`,
              permitted(sql`${records.request}`),
            ),
          )
          .limit(1),
      )
      if (rows[0] === undefined) return yield* failure("forbidden")
      return yield* parseRow(rows[0])
    })
    const authorizeDraft = Effect.fnUntraced(function* (
      machineId: string,
      input: Pick<Request, "execution" | "target">,
    ) {
      if (machineId !== input.execution.machine.machineId)
        return yield* failure("forbidden")
      const rows = yield* M.query(() =>
        db.all(sql`SELECT 1 AS allowed FROM
          (SELECT ${canonicalJson({ execution: input.execution, target: input.target })} AS chat_intent)
          WHERE ${permitted(sql`chat_intent`)}`),
      )
      if (rows.length !== 1) return yield* failure("forbidden")
    })
    const enqueue = Effect.fn("ChatOperations.enqueue")(function* (
      machineId: string,
      raw: Request,
    ) {
      const input = yield* M.decode(Request, raw)
      if (machineId !== input.execution.machine.machineId)
        return yield* failure("forbidden")
      // No deliverable intent exists until every immutable object is present.
      if (input.operation._tag === "post" && input.operation.files?.length) {
        yield* authorizeDraft(machineId, input)
        yield* Effect.forEach(input.operation.files ?? [], (file, index) =>
          media.verify(postMediaAddress(input, index, file.media)),
        )
      }
      const request = canonicalJson(input)
      const rows = yield* M.query(() =>
        db
          .insert(records)
          .select(
            sql`
      SELECT ${input.target.workspaceId}, ${input.id}, ${input.target.connectionId}, 'Pending', 1,
        chat_intent, NULL, NULL, NULL, NULL
      FROM (SELECT ${request} AS chat_intent) WHERE ${permitted(sql`chat_intent`)}
    `,
          )
          .onConflictDoNothing()
          .returning(),
      )
      if (rows[0] !== undefined) return yield* parseRow(rows[0])
      const existing = yield* get(machineId, {
        workspaceId: input.target.workspaceId,
        id: input.id,
        execution: input.execution,
      })
      if (canonicalJson(existing.request) !== request)
        return yield* failure("conflict")
      return existing
    })
    const ownerGuard = (
      owner: ConnectionOwner,
      input: { readonly workspaceId: string; readonly connectionId: string },
    ) =>
      owner.workspaceId === input.workspaceId
        ? ownedBy(owner, input.connectionId)
        : sql`0`
    const load = Effect.fn("ChatOperations.load")(function* (
      owner: ConnectionOwner,
      input: typeof Address.Type & { readonly connectionId: string },
    ) {
      const rows = yield* M.query(() =>
        db
          .select()
          .from(records)
          .where(
            and(
              address(input),
              eq(records.connectionId, input.connectionId),
              ownerGuard(owner, input),
              permitted(sql`${records.request}`),
            ),
          )
          .limit(1),
      )
      if (rows[0] === undefined) return yield* failure("forbidden")
      return { row: rows[0], record: yield* parseRow(rows[0]) }
    })
    const deliveries = Effect.fn("ChatOperations.deliveries")(function* (
      rawOwner: ConnectionOwner,
      raw: typeof List.Type,
    ) {
      const owner = yield* M.decode(ConnectionOwner, rawOwner)
      const input = yield* M.decode(List, raw)
      const rows = yield* M.query(() =>
        db
          .select()
          .from(records)
          .where(
            and(
              eq(records.workspaceId, input.workspaceId),
              eq(records.connectionId, input.connectionId),
              eq(records.phase, input.phase),
              ownerGuard(owner, input),
              permitted(sql`${records.request}`),
              input.after === undefined
                ? undefined
                : gt(records.id, input.after),
            ),
          )
          .orderBy(records.id)
          .limit(input.limit + 1),
      )
      return M.page(
        yield* Effect.forEach(rows, parseRow),
        input.limit,
        (item) => item.request.id,
      )
    })
    const reserve = Effect.fn("ChatOperations.reserve")(function* (
      rawOwner: ConnectionOwner,
      raw: typeof Reserve.Type,
    ): Effect.fn.Return<Reservation, M.PersistenceError> {
      const owner = yield* M.decode(ConnectionOwner, rawOwner)
      const input = yield* M.decode(Reserve, raw)
      const before = yield* load(owner, input)
      if (
        before.record.phase !== "Pending" ||
        before.record.revision !== input.expectedRevision
      )
        return { _tag: "Unavailable", record: before.record }
      const rows = yield* M.query(() =>
        db
          .update(records)
          .set({
            phase: "Reserved",
            revision: input.expectedRevision + 1,
            reservationId: input.reservationId,
            connectorId: owner.connectorId,
            ownershipGeneration: owner.ownershipGeneration ?? 1,
          })
          .where(
            and(
              address(input),
              eq(records.phase, "Pending"),
              eq(records.revision, input.expectedRevision),
              ownerGuard(owner, input),
              permitted(sql`${records.request}`),
            ),
          )
          .returning(),
      )
      if (rows[0] === undefined)
        return {
          _tag: "Unavailable",
          record: (yield* load(owner, input)).record,
        }
      return { _tag: "Granted", record: yield* parseRow(rows[0]) }
    })
    const complete = Effect.fn("ChatOperations.complete")(function* (
      rawOwner: ConnectionOwner,
      raw: typeof Complete.Type,
    ) {
      const owner = yield* M.decode(ConnectionOwner, rawOwner)
      const input = yield* M.decode(Complete, raw)
      const before = yield* load(owner, input)
      if (
        before.row.reservationId !== input.reservationId ||
        before.row.connectorId !== owner.connectorId ||
        before.row.ownershipGeneration !== (owner.ownershipGeneration ?? 1)
      )
        return yield* failure("conflict")
      if (!matches(before.record.request, input.result))
        return yield* failure("invalid_input")
      if (input.result._tag === "download")
        yield* media.verify({ ...input, media: input.result.media })
      if (before.record.result !== null) {
        if (canonicalJson(before.record.result) === canonicalJson(input.result))
          return before.record
        return yield* failure("conflict")
      }
      const rows = yield* M.query(() =>
        db
          .update(records)
          .set({
            phase: phase(input.result),
            result: canonicalJson(input.result),
            revision: before.record.revision + 1,
          })
          .where(
            and(
              address(input),
              eq(records.phase, "Reserved"),
              eq(records.revision, before.record.revision),
              eq(records.reservationId, input.reservationId),
              eq(records.connectorId, owner.connectorId),
              eq(records.ownershipGeneration, owner.ownershipGeneration ?? 1),
              ownerGuard(owner, input),
              permitted(sql`${records.request}`),
            ),
          )
          .returning(),
      )
      if (rows[0] !== undefined) return yield* parseRow(rows[0])
      const current = (yield* load(owner, input)).record
      if (
        current.result !== null &&
        canonicalJson(current.result) === canonicalJson(input.result)
      )
        return current
      return yield* failure("conflict")
    })
    const uploadMedia = Effect.fn("ChatOperations.uploadMedia")(function* (
      rawOwner: ConnectionOwner,
      raw: typeof MediaUpload.Type,
      body: ReadableStream<Uint8Array>,
    ) {
      const owner = yield* M.decode(ConnectionOwner, rawOwner)
      const input = yield* M.decode(MediaUpload, raw)
      const validate = Effect.fnUntraced(function* () {
        const before = yield* load(owner, input)
        if (
          before.record.phase !== "Reserved" ||
          before.row.reservationId !== input.reservationId ||
          before.row.connectorId !== owner.connectorId ||
          before.row.ownershipGeneration !== (owner.ownershipGeneration ?? 1)
        )
          return yield* failure("conflict")
        if (
          before.record.request.operation._tag !== "download" ||
          input.media.bytes > before.record.request.operation.maxBytes
        )
          return yield* failure("invalid_input")
      })
      yield* validate()
      yield* media.put(
        {
          workspaceId: input.workspaceId,
          id: input.id,
          reservationId: input.reservationId,
          media: input.media,
        },
        body,
      )
      // An upload racing revocation can leave an unreachable object, never a readable result.
      yield* validate()
      return input.media
    })
    const mediaContent = Effect.fn("ChatOperations.mediaContent")(function* (
      machineId: string,
      input: typeof Get.Type,
    ) {
      const record = yield* get(machineId, input)
      if (
        record.phase !== "Succeeded" ||
        record.result?._tag !== "download" ||
        record.reservationId === null
      )
        return yield* failure("conflict")
      const body = yield* media.content({
        ...input,
        reservationId: record.reservationId,
        media: record.result.media,
      })
      // Check authority after the object read too, before releasing any bytes to HTTP.
      yield* get(machineId, input).pipe(
        Effect.tapError(() =>
          Effect.tryPromise({
            try: () => body.cancel(),
            catch: () => failure("storage"),
          }).pipe(Effect.ignore),
        ),
      )
      return { body, media: record.result.media }
    })
    const uploadPost = Effect.fn("ChatOperations.uploadPost")(function* (
      machineId: string,
      raw: typeof PostUpload.Type,
      body: ReadableStream<Uint8Array>,
    ) {
      const input = yield* M.decode(PostUpload, raw)
      // Staging grants no delivery authority and does not publish an incomplete intent.
      yield* authorizeDraft(machineId, input)
      yield* media.put(
        postMediaAddress(input, input.index, input.file.media),
        body,
      )
      yield* authorizeDraft(machineId, input)
      return input.file.media
    })
    const postContent = Effect.fn("ChatOperations.postContent")(function* (
      rawOwner: ConnectionOwner,
      raw: typeof PostContent.Type,
    ) {
      const owner = yield* M.decode(ConnectionOwner, rawOwner)
      const input = yield* M.decode(PostContent, raw)
      const validate = Effect.fnUntraced(function* () {
        const before = yield* load(owner, input)
        if (
          before.record.phase !== "Reserved" ||
          before.row.reservationId !== input.reservationId ||
          before.row.connectorId !== owner.connectorId ||
          before.row.ownershipGeneration !== (owner.ownershipGeneration ?? 1)
        )
          return yield* failure("conflict")
        const operation = before.record.request.operation
        const file =
          operation._tag === "post" ? operation.files?.[input.index] : undefined
        if (file === undefined) return yield* failure("invalid_input")
        return { request: before.record.request, media: file.media }
      })
      const stored = yield* validate()
      const body = yield* media.content(
        postMediaAddress(stored.request, input.index, stored.media),
      )
      yield* validate().pipe(
        Effect.tapError(() =>
          Effect.tryPromise({
            try: () => body.cancel(),
            catch: () => failure("storage"),
          }).pipe(Effect.ignore),
        ),
      )
      return { body, media: stored.media }
    })
    return ChatOperations.of({
      enqueue,
      get,
      deliveries,
      reserve,
      complete,
      uploadMedia,
      mediaContent,
      uploadPost,
      postContent,
    })
  }),
)
