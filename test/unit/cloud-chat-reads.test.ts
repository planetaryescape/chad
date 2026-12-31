import { createHash } from "node:crypto"
import { it } from "@effect/vitest"
import {
  DateTime,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Option,
  Redacted,
  Result,
  Schema,
  Stream,
} from "effect"
import { Chat, ChatMarkdown, ChatTest, ChatThread } from "effect/chat"
import { HttpClient, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { expect } from "vitest"
import { CurrentSession, type Turn } from "../../src/Session.ts"
import * as Operation from "../../src/cloud-connectors/ChatOperation.ts"
import * as ActiveExecution from "../../src/executor/ActiveExecution.ts"
import * as PluginChat from "../../src/executor/PluginChat.ts"
import * as Reads from "../../src/executor/Chat.ts"
import * as Progress from "../../src/executor/Progress.ts"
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
  const uploads: Array<{
    input: typeof Operation.PostUpload.Type
    content: Uint8Array
  }> = []
  let uploadStatus = 200
  const http = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      expect(request.headers.authorization).toBe("Bearer machine-fixture")
      if (request.body._tag !== "Uint8Array") throw new Error("Expected JSON")
      if (url.pathname.endsWith("/post/upload")) {
        const input = yield* Schema.decodeEffect(
          Schema.fromJsonString(Operation.PostUpload),
        )(decodeURIComponent(request.headers["x-chad-chat-media"] ?? ""))
        expect(input.file.media).toEqual({
          bytes: request.body.body.byteLength,
          sha256: createHash("sha256").update(request.body.body).digest("hex"),
        })
        uploads.push({ input, content: request.body.body })
        return HttpClientResponse.fromWeb(
          request,
          Response.json(input.file.media, { status: uploadStatus }),
        )
      }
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
  return {
    bind,
    requests,
    gets,
    uploads,
    rejectUploads: () => {
      uploadStatus = 403
    },
  }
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
  "progress posts, edits and removes through the bound execution while preserving controls and redaction",
  () =>
    Effect.gen(function* () {
      const edited = yield* Deferred.make<void>()
      const { bind, requests } = yield* setup((request) => {
        switch (request.operation._tag) {
          case "post":
            return {
              result: { _tag: "post", id: "status", thread, timestamp: 4321 },
            }
          case "edit":
            return { result: { _tag: "edit" } }
          case "delete":
            return { result: { _tag: "delete" } }
          default:
            throw new Error("unexpected read")
        }
      })
      const progress = yield* Progress.make({
        chat: (reference, source, beforeAction) => {
          expect(reference).toEqual(execution)
          expect(source).toMatchObject({
            connection: "discord",
            actorId: "owner",
            threadId: "thread",
          })
          const chat = bind(reference, target, beforeAction)
          return {
            ...chat,
            edit: (...args) =>
              chat
                .edit(...args)
                .pipe(Effect.tap(() => Deferred.succeed(edited, undefined))),
          }
        },
        sources: new Map([
          [
            "session",
            {
              canonical: "canonical",
              source: {
                connection: "discord",
                platform: "discord",
                threadId: "thread",
                actorId: "owner",
              },
            },
          ],
        ]),
        interval: Duration.zero,
        scrub: (_session, text) =>
          text.replaceAll("private-value", "[redacted]"),
      })(
        execution,
        {
          id: "turn",
          session: { id: "session", thread, kind: "thread", directory: "." },
          origin: { _tag: "Plugin", plugin: "test", label: "progress" },
          prompt: "",
          startedAt: DateTime.makeUnsafe(0),
          resumed: false,
        },
        {
          resumed: false,
          committedThrough: -1,
          prompt: "",
          promptHeld: false,
          history: [],
          environment: null,
          system: "",
          usage: {
            inputTokens: 0,
            outputTokens: 0,
            cacheRead: 0,
            cacheWrite: 0,
            contextTokens: 0,
          },
        },
        Effect.void,
      )
      yield* progress.observe({ _tag: "ScriptDelta", delta: "private-value" })
      yield* TestClock.adjust(0)
      yield* Deferred.await(edited)
      yield* progress.remove
      yield* progress.remove
      const posted = requests.find(
        (request) => request.operation._tag === "post",
      )?.operation
      const changed = requests.find(
        (request) => request.operation._tag === "edit",
      )?.operation
      expect(posted?._tag).toBe("post")
      expect(changed?._tag).toBe("edit")
      if (posted?._tag !== "post" || changed?._tag !== "edit")
        throw new Error("missing progress writes")
      expect(posted.actions?.length).toBeGreaterThan(0)
      expect(changed.actions).toEqual(posted.actions)
      expect(changed.markdown).toContain("[redacted]")
      expect(changed.markdown).not.toContain("private-value")
      expect(changed.messageId).toBe("status")
      expect(
        requests
          .filter((request) => request.operation._tag === "delete")
          .map((request) => request.operation),
      ).toEqual([{ _tag: "delete", messageId: "status" }])
      expect(
        requests.every(
          (request) =>
            request.execution.attemptId === "attempt" &&
            request.target.actorId === "owner",
        ),
      ).toBe(true)
    }).pipe(Effect.scoped),
)

it.effect(
  "writes refuse wrong scope, expired authority and oversized file content without creating intents",
  () =>
    Effect.gen(function* () {
      const { bind, requests } = yield* setup(() => ({
        result: { _tag: "Unknown" },
      }))
      const chat = bind(execution, target, Effect.void)
      const denied = bind(
        execution,
        target,
        Effect.fail(
          new CloudError({ operation: "authority", reason: "WrongExecution" }),
        ),
      )
      for (const call of [
        chat.post(parent, { markdown: "wrong conversation" }),
        chat.edit(parent, "message", { markdown: "wrong conversation" }),
        chat.delete(parent, "message"),
        denied.post(thread, { markdown: "expired" }),
        denied.edit(thread, "message", { markdown: "expired" }),
        denied.delete(thread, "message"),
      ])
        expect(yield* Effect.result(call)).toMatchObject({
          _tag: "Failure",
          failure: { reason: { _tag: "Forbidden" } },
        })
      expect(
        yield* Effect.result(
          chat.post(thread, {
            markdown: "do not drop file",
            files: Array.from({ length: 11 }, () => ({
              name: "data",
              contentType: "application/octet-stream",
              content: bytes,
            })),
          }),
        ),
      ).toMatchObject({
        _tag: "Failure",
        failure: { reason: { _tag: "TooLarge", subject: "files" } },
      })
      expect(requests).toHaveLength(0)
      expect(
        yield* Effect.result(chat.post(thread, { markdown: "uncertain" })),
      ).toMatchObject({ _tag: "Failure", failure: { retry: "uncertain" } })
      expect(requests).toHaveLength(1)
    }),
)

it.effect(
  "transport retries retain one write intent and preserve the provider receipt rather than allocating a second send",
  () =>
    Effect.gen(function* () {
      const accepted = yield* Deferred.make<void>()
      const { bind, requests, uploads, rejectUploads } = yield* setup(
        (_, count) => ({
          result: { _tag: "post", id: "message", thread, timestamp: 1234 },
          status: count === 1 ? 503 : 200,
        }),
      )
      const read = bind(
        execution,
        target,
        Deferred.succeed(accepted, undefined).pipe(Effect.asVoid),
      )
      const fiber = yield* Effect.forkChild(
        read.post(thread, {
          markdown: "  exact é📎  ",
          replyTo: { messageId: "original" },
          files: [
            {
              name: "résumé 📎.bin",
              contentType: "application/octet-stream",
              content: bytes,
            },
            {
              name: "empty.md",
              contentType: "text/markdown",
              content: new Uint8Array(),
            },
          ],
        }),
      )
      yield* Deferred.await(accepted)
      yield* TestClock.adjust("100 millis")
      const posted = yield* Fiber.join(fiber)
      expect(posted.id).toBe("message")
      expect(DateTime.toEpochMillis(posted.timestamp)).toBe(1234)
      expect(requests[0]?.operation).toMatchObject({
        _tag: "post",
        markdown: "  exact é📎  ",
        replyTo: { messageId: "original" },
      })
      expect(requests).toHaveLength(2)
      expect(requests[0]).toEqual(requests[1])
      expect(uploads).toHaveLength(2)
      expect(uploads.map((item) => item.content)).toEqual([
        bytes,
        new Uint8Array(),
      ])
      expect(
        uploads.every(
          (item) =>
            item.input.id === requests[0]?.id &&
            item.input.execution.attemptId === "attempt",
        ),
      ).toBe(true)
      expect(requests[0]?.operation).toMatchObject({
        files: uploads.map((item) => item.input.file),
      })
      const long = "First paragraph\n" + "é📎".repeat(2500)
      const split = yield* ChatMarkdown.post(thread, long, {
        maxParts: 1,
        minWriteInterval: Duration.zero,
        overflow: { file: { name: "answer.md" } },
      }).pipe(Effect.provideService(Chat.Chat, read))
      const overflow = uploads.at(-1)
      expect(overflow?.input.file.name).toBe("answer.md")
      expect(
        split.parts
          .filter((part) => part.kind === "text")
          .map((part) => part.text)
          .join("") + new TextDecoder().decode(overflow?.content),
      ).toBe(long)
      const acceptedCount = requests.length
      rejectUploads()
      expect(
        yield* Effect.result(
          read.post(thread, {
            markdown: "not deliverable",
            files: [
              { name: "refused", contentType: "text/plain", content: bytes },
            ],
          }),
        ),
      ).toMatchObject({
        _tag: "Failure",
        failure: { retry: "denied", reason: { _tag: "Forbidden" } },
      })
      expect(requests).toHaveLength(acceptedCount)
    }),
)

it.effect(
  "plugin calls resolve the calling execution lazily and never use background authority for a missing or expired turn",
  () =>
    Effect.gen(function* () {
      const active = yield* ActiveExecution.ActiveExecution
      const provider = yield* ChatTest.ChatTest
      const backgroundThread = yield* provider.makeThread()
      const { bind, requests } = yield* setup((request) => ({
        result:
          request.operation._tag === "history"
            ? { _tag: "history", messages: [], next: null, parent: null }
            : {
                _tag: "post",
                id: "remote-message",
                thread: ChatThread.make("discord", request.target.threadId),
                timestamp: 1234,
              },
      }))
      let hasTarget = true
      let expired = false
      const chat = PluginChat.make({
        bind,
        current: active.current,
        target: () => (hasTarget ? target : undefined),
      })
      const turn: Turn = {
        id: execution.turnId,
        session: {
          id: execution.sessionId,
          thread,
          kind: "direct",
          directory: "/work",
        },
        origin: { _tag: "Plugin", plugin: "test", label: "test" },
        prompt: "test",
        startedAt: DateTime.makeUnsafe(0),
        resumed: false,
      }
      const current = CurrentSession.of({
        session: turn.session,
        turn: Effect.succeedSome(turn),
      })
      // Construct both kinds of call outside CurrentSession, as a plugin built at boot can.
      const post = chat.post(thread, { markdown: "remote plugin post" })
      const history = Stream.runCollect(
        chat.history(thread, { direction: "backward" }),
      )
      const denied = {
        _tag: "Failure",
        failure: { reason: { _tag: "Forbidden" } },
      }
      expect(
        yield* Effect.result(post).pipe(
          Effect.provideService(CurrentSession, current),
        ),
      ).toMatchObject(denied)
      yield* Effect.gen(function* () {
        yield* active.enter({
          execution,
          authority: {
            beforeAction: Effect.suspend(() =>
              expired
                ? Effect.fail(
                    new CloudError({
                      operation: "gate",
                      reason: "WrongExecution",
                    }),
                  )
                : Effect.void,
            ),
            checkpoint: () => Effect.void,
            controls: Effect.succeed({ controls: [], next: null }),
            acknowledge: () => Effect.void,
          },
        })
        expect((yield* post).id).toBe("remote-message")
        expect(yield* history).toEqual([])
        expect(
          yield* Effect.result(
            chat.post(backgroundThread, { markdown: "wrong thread" }),
          ),
        ).toMatchObject(denied)
        hasTarget = false
        expect(yield* Effect.result(post)).toMatchObject(denied)
        hasTarget = true
        expect(
          yield* Effect.result(post).pipe(
            Effect.provideService(CurrentSession, {
              ...current,
              turn: Effect.succeedSome({ ...turn, id: "later-turn" }),
            }),
          ),
        ).toMatchObject(denied)
        expired = true
        expect(yield* Effect.result(post)).toMatchObject(denied)
        expect(yield* Effect.result(history)).toMatchObject(denied)
      }).pipe(Effect.scoped, Effect.provideService(CurrentSession, current))
      expect(
        yield* Effect.result(post).pipe(
          Effect.provideService(CurrentSession, current),
        ),
      ).toMatchObject(denied)
      expect(requests.map((request) => request.operation._tag)).toEqual([
        "post",
        "history",
      ])
      expect(yield* provider.calls).toEqual([])
      expect(
        yield* Effect.result(
          chat.post(backgroundThread, { markdown: "unbound plugin event" }),
        ),
      ).toMatchObject(denied)
      expect(
        yield* Effect.result(
          Stream.runCollect(
            chat.history(backgroundThread, { direction: "backward" }),
          ),
        ),
      ).toMatchObject(denied)
      expect(yield* provider.calls).toEqual([])
    }).pipe(
      Effect.scoped,
      Effect.provide([
        ActiveExecution.layer,
        ChatTest.layer({ platform: "discord" }),
      ]),
    ),
)
