import { createHash } from "node:crypto"
import { it } from "@effect/vitest"
import {
  DateTime,
  Deferred,
  Effect,
  Fiber,
  Option,
  Redacted,
  Result,
  Schema,
  Stream,
} from "effect"
import { ChatThread } from "effect/chat"
import { HttpClient, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { expect } from "vitest"
import * as Operation from "../../src/cloud-connectors/ChatOperation.ts"
import * as Reads from "../../src/executor/ChatReads.ts"
import { CloudError } from "../../src/executor/Protocol.ts"

const execution = {
  sessionId: "session",
  requestKey: "request",
  turnId: "turn",
  attemptId: "attempt",
  machine: { machineId: "desktop", incarnationId: "incarnation" },
}
const target = {
  workspaceId: "workspace",
  connectionId: "discord",
  threadId: "thread",
  actorId: "owner",
}
const thread = ChatThread.make("discord", "thread")
const parent = ChatThread.make("discord", "parent")
const bytes = new Uint8Array([0, 255, 128, 3, 17])
const ref = {
  sha256: createHash("sha256").update(bytes).digest("hex"),
  bytes: bytes.byteLength,
}
const message = (id: string, source = thread) => ({
  id,
  thread: source,
  author: { id: "author", isSelf: false, isBot: false },
  text: "  exact <@123>\n```\n& é📎\n```  ",
  mentions: [
    { kind: "user" as const, id: "123", start: 8, end: 14, isSelf: false },
  ],
  attachments: [{ id: `${id}/file`, name: "é📎" }],
  timestamp: 1234,
  raw: { content: "unchanged" },
})

const setup = Effect.fnUntraced(function* (
  answer: (
    request: Operation.Request,
    count: number,
  ) => {
    readonly result: Operation.Result
    readonly status?: number
  },
  content = bytes,
) {
  const requests: Array<Operation.Request> = []
  const gets: Array<typeof Operation.Get.Type> = []
  const http = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      expect(request.headers.authorization).toBe("Bearer machine-fixture")
      if (request.body._tag !== "Uint8Array") throw new Error("Expected JSON")
      const raw: unknown = JSON.parse(
        new TextDecoder().decode(request.body.body),
      )
      if (url.pathname.endsWith("/media/content")) {
        gets.push(yield* Schema.decodeUnknownEffect(Operation.Get)(raw))
        return HttpClientResponse.fromWeb(
          request,
          new Response(new Uint8Array(content), {
            headers: {
              "content-type": "application/octet-stream",
              "content-length": String(ref.bytes),
              "x-chad-sha256": ref.sha256,
            },
          }),
        )
      }
      expect(url.pathname).toBe("/api/persistence/chat/enqueue")
      const input = yield* Schema.decodeUnknownEffect(Operation.Request)(raw)
      requests.push(input)
      const response = answer(input, requests.length)
      const phase = response.result._tag
      return HttpClientResponse.fromWeb(
        request,
        Response.json(
          {
            request: input,
            phase:
              phase === "Failed" || phase === "Unknown" ? phase : "Succeeded",
            revision: 3,
            reservationId: "reservation",
            result: response.result,
          },
          { status: response.status ?? 200 },
        ),
      )
    }).pipe(Effect.orDie),
  )
  // Only construction has HttpClient: calls must use the captured clients.
  const bind = yield* Reads.make({
    url: "https://cloud.invalid",
    machineId: "desktop",
    token: Redacted.make("machine-fixture"),
  }).pipe(Effect.provideService(HttpClient.HttpClient, http))
  return { bind, requests, gets }
})

it.effect(
  "reads before a CurrentSession preserve exact messages, timestamps and parent opener identity",
  () =>
    Effect.gen(function* () {
      const { bind, requests } = yield* setup((request) => {
        switch (request.operation._tag) {
          case "fetchMessage":
            return {
              result: { _tag: "fetchMessage", message: message("message") },
            }
          case "opener":
            return {
              result: {
                _tag: "opener",
                message: message("thread", parent),
                parent,
              },
            }
          default:
            return {
              result: {
                _tag: "getThread",
                info: {
                  thread,
                  parent,
                  kind: "thread",
                  createdAt: 5678,
                  raw: null,
                },
              },
            }
        }
      })
      let checks = 0
      const read = bind(
        execution,
        target,
        Effect.sync(() => {
          checks++
        }),
      )
      const fetched = yield* read.fetchMessage(thread, "message")
      expect({
        ...fetched,
        timestamp: DateTime.toEpochMillis(fetched.timestamp),
      }).toEqual(message("message"))
      const opener = yield* read.opener(thread)
      expect(Option.isSome(opener)).toBe(true)
      if (Option.isSome(opener)) {
        expect(opener.value.thread).toEqual(parent)
        expect(opener.value.id).toBe("thread")
        expect(opener.value.attachments[0]?.id).toBe("thread/file")
        expect(DateTime.toEpochMillis(opener.value.timestamp)).toBe(1234)
      }
      const info = yield* read.getThread(thread)
      expect(info.parent).toEqual(parent)
      expect(info.createdAt && DateTime.toEpochMillis(info.createdAt)).toBe(
        5678,
      )
      expect(checks).toBe(3)
      expect(
        requests.every(
          (request) =>
            request.execution.attemptId === "attempt" &&
            request.target.actorId === "owner",
        ),
      ).toBe(true)
      expect(new Set(requests.map((request) => request.id)).size).toBe(3)
    }),
)

it.effect(
  "history lazily follows short nonterminal pages with exclusive cursors in either direction",
  () =>
    Effect.gen(function* () {
      for (const direction of ["forward", "backward"] as const) {
        const ids =
          direction === "forward"
            ? ["thread", "two", "three"]
            : ["three", "two", "thread"]
        const { bind, requests } = yield* setup((request) => {
          if (request.operation._tag !== "history")
            throw new Error("Expected history")
          const index =
            request.operation.from === "start"
              ? 0
              : ids.indexOf(request.operation.from ?? "") + 1
          const id = ids[index]
          if (id === undefined) throw new Error("Read beyond terminal page")
          return {
            result: {
              _tag: "history",
              messages: [message(id, id === "thread" ? parent : thread)],
              next: index === 2 ? null : id,
              parent,
            },
          }
        })
        const history = bind(execution, target, Effect.void).history(thread, {
          direction,
          from: "start",
        })
        expect(requests).toHaveLength(0)
        expect(
          (yield* Stream.runCollect(history.pipe(Stream.take(1)))).map(
            (item) => item.id,
          ),
        ).toEqual([ids[0]])
        expect(requests).toHaveLength(1)
        const all = yield* Stream.runCollect(history)
        expect(all.map((item) => item.id)).toEqual(ids)
        expect(all.find((item) => item.id === "thread")?.thread).toEqual(parent)
        expect(requests.slice(1).map((request) => request.operation)).toEqual(
          ["start", ids[0], ids[1]].map((from) => ({
            _tag: "history",
            direction,
            from,
            limit: 20,
          })),
        )
      }
      const { bind, requests } = yield* setup((_, count) => {
        const id = count === 2 ? "b" : "a"
        return {
          result: {
            _tag: "history",
            messages: [message(id)],
            next: id,
            parent: null,
          },
        }
      })
      const result = yield* Effect.result(
        Stream.runDrain(
          bind(execution, target, Effect.void).history(thread, {
            direction: "backward",
          }),
        ),
      )
      expect(Result.isFailure(result) && result.failure.reason._tag).toBe(
        "InvalidResponse",
      )
      expect(requests).toHaveLength(3)
    }),
)

it.effect(
  "downloads use normalized ids, bounded private media and verified complete bytes, including parent openers",
  () =>
    Effect.gen(function* () {
      for (const corrupt of [false, true]) {
        const { bind, requests, gets } = yield* setup(
          () => ({ result: { _tag: "download", media: ref } }),
          corrupt ? new Uint8Array([1, 255, 128, 3, 17]) : bytes,
        )
        const attachment = {
          id: "thread/file",
          url: "https://untrusted.invalid/do-not-fetch",
        }
        const stream = bind(execution, target, Effect.void).download(
          parent,
          attachment,
          { maxBytes: Operation.maxMediaBytes + 10 },
        )
        expect(requests).toHaveLength(0)
        const result = yield* Effect.result(Stream.mkUint8Array(stream))
        if (corrupt)
          expect(Result.isFailure(result) && result.failure.reason._tag).toBe(
            "InvalidResponse",
          )
        else expect(Result.isSuccess(result) && result.success).toEqual(bytes)
        expect(requests[0]?.operation).toEqual({
          _tag: "download",
          threadId: "parent",
          messageId: "thread",
          attachmentId: "thread/file",
          maxBytes: Operation.maxMediaBytes,
        })
        expect(gets).toEqual([
          { workspaceId: target.workspaceId, id: requests[0]?.id, execution },
        ])
      }
      const { bind, gets } = yield* setup(() => ({
        result: { _tag: "download", media: ref },
      }))
      let checks = 0
      const read = bind(
        execution,
        target,
        Effect.suspend(() => {
          checks++
          return checks === 1
            ? Effect.void
            : Effect.fail(
                new CloudError({
                  operation: "authority",
                  reason: "WrongExecution",
                }),
              )
        }),
      )
      const denied = yield* Effect.result(
        Stream.runDrain(
          read.download(thread, { id: "message/file" }, { maxBytes: 5 }),
        ),
      )
      expect(Result.isFailure(denied) && denied.failure.reason._tag).toBe(
        "Forbidden",
      )
      expect(gets).toHaveLength(0)
    }),
)

it.effect(
  "authority, wrong conversations, malformed downloads and failed results refuse access without fetching bytes",
  () =>
    Effect.gen(function* () {
      const { bind, requests, gets } = yield* setup(() => ({
        result: { _tag: "Failed", reason: "Forbidden", retry: "denied" },
      }))
      const read = bind(execution, target, Effect.void)
      const denied = bind(
        execution,
        target,
        Effect.fail(
          new CloudError({ operation: "authority", reason: "WrongExecution" }),
        ),
      )
      const local = [
        denied.fetchMessage(thread, "message"),
        read.fetchMessage(parent, "message"),
        read.getThread(ChatThread.make("slack", "thread")),
        read.opener(parent),
        Stream.runDrain(read.history(parent, { direction: "forward" })),
        Stream.runDrain(
          read.download(parent, { id: "other/file" }, { maxBytes: 5 }),
        ),
      ]
      for (const effect of local) {
        const result = yield* Effect.result(effect)
        expect(Result.isFailure(result) && result.failure.reason._tag).toBe(
          "Forbidden",
        )
      }
      for (const maxBytes of [0, -1, 1.5, NaN, Infinity]) {
        const result = yield* Effect.result(
          Stream.runDrain(
            read.download(thread, { id: "message/file" }, { maxBytes }),
          ),
        )
        expect(Result.isFailure(result) && result.failure.reason._tag).toBe(
          "InvalidRequest",
        )
      }
      for (const id of [
        "file",
        "/file",
        "message/",
        "https://evil.invalid/file",
      ]) {
        const result = yield* Effect.result(
          Stream.runDrain(read.download(thread, { id }, { maxBytes: 5 })),
        )
        expect(Result.isFailure(result) && result.failure.reason._tag).toBe(
          "InvalidRequest",
        )
      }
      expect(requests).toHaveLength(0)
      const result = yield* Effect.result(
        Stream.runDrain(
          read.download(thread, { id: "message/file" }, { maxBytes: 5 }),
        ),
      )
      expect(Result.isFailure(result) && result.failure.reason._tag).toBe(
        "Forbidden",
      )
      expect(requests).toHaveLength(1)
      expect(gets).toHaveLength(0)
      for (const [response, reason] of [
        [{ _tag: "Unknown" }, "Unknown"],
        [
          { _tag: "Failed", reason: "Transport", retry: "uncertain" },
          "Unknown",
        ],
        [{ _tag: "Failed", reason: "NotFound", retry: "denied" }, "NotFound"],
        [{ _tag: "download", media: { ...ref, bytes: 6 } }, "InvalidResponse"],
        [
          { _tag: "fetchMessage", message: message("message", parent) },
          "InvalidResponse",
        ],
      ] as const) {
        const fixture = yield* setup(() => ({ result: response }))
        const failed = yield* Effect.result(
          Stream.runDrain(
            fixture
              .bind(execution, target, Effect.void)
              .download(thread, { id: "message/file" }, { maxBytes: 5 }),
          ),
        )
        expect(Result.isFailure(failed) && failed.failure.reason._tag).toBe(
          reason,
        )
        if (Result.isFailure(failed))
          expect(failed.failure.retry).not.toBe("retry")
        expect(fixture.gets).toHaveLength(0)
      }
    }),
)

it.effect(
  "transport retries retain one read intent rather than resubmitting a new operation",
  () =>
    Effect.gen(function* () {
      const accepted = yield* Deferred.make<void>()
      const { bind, requests } = yield* setup((_, count) => ({
        result: { _tag: "fetchMessage", message: message("message") },
        status: count === 1 ? 503 : 200,
      }))
      const read = bind(
        execution,
        target,
        Deferred.succeed(accepted, undefined).pipe(Effect.asVoid),
      )
      const fiber = yield* Effect.forkChild(
        read.fetchMessage(thread, "message"),
      )
      yield* Deferred.await(accepted)
      yield* TestClock.adjust("100 millis")
      expect((yield* Fiber.join(fiber)).id).toBe("message")
      expect(requests).toHaveLength(2)
      expect(requests[0]).toEqual(requests[1])
    }),
)
