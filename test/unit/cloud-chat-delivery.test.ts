import { createHash } from "node:crypto"
import {
  DateTime,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Redacted,
  Schema,
  Stream,
} from "effect"
import { Chat, ChatError, type ChatMessage, ChatTest } from "effect/chat"
import { HttpClient, HttpClientResponse } from "effect/http"
import { expect, test } from "vitest"
import * as Delivery from "../../src/cloud-connectors/ChatDelivery.ts"
import * as Operation from "../../src/cloud-connectors/ChatOperation.ts"

const pending = (
  id: string,
  operation: Operation.Operation,
  threadId = "channel",
): Operation.Record => ({
  request: {
    version: 1,
    id,
    execution: {
      sessionId: "session",
      requestKey: "request",
      turnId: "turn",
      attemptId: "attempt",
      machine: { machineId: "desktop", incarnationId: "incarnation" },
    },
    target: {
      workspaceId: "workspace",
      connectionId: "discord",
      threadId,
      actorId: "owner",
    },
    operation,
  },
  phase: "Pending",
  revision: 1,
  reservationId: null,
  result: null,
})

const cloud = (
  initial: ReadonlyArray<Operation.Record>,
  identity: "scoped" | "machine" = "scoped",
) => {
  const owner =
    identity === "scoped"
      ? {
          workspaceId: "workspace",
          connectorId: "hetzner",
          ownershipGeneration: 4,
        }
      : { workspaceId: "workspace", connectorId: "desktop" }
  const rows = new Map(initial.map((row) => [row.request.id, row]))
  const completions: Array<typeof Operation.Complete.Type> = []
  const reservations: Array<typeof Operation.Reserve.Type> = []
  const lists: Array<typeof Operation.List.Type> = []
  const uploads: Array<{ id: string; content: Uint8Array }> = []
  const contents = new Map<string, { content: Uint8Array; status?: number }>()
  const reads: Array<typeof Operation.PostContent.Type> = []
  const unavailable = new Set<string>()
  let loseCompletion = false
  let includeReserved = false
  let loseReservation = false
  const http = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      expect(request.headers.authorization).toBe("Bearer connector-fixture")
      expect(request.headers["x-chad-client-id"]).toBe(
        identity === "scoped" ? "hetzner-client" : undefined,
      )
      expect(request.headers["x-chad-machine-id"]).toBe(
        identity === "machine" ? "desktop" : undefined,
      )
      if (request.body._tag !== "Uint8Array")
        throw new Error("Expected JSON body")
      if (url.pathname === "/api/persistence/chat/media/upload") {
        const metadata = yield* Schema.decodeEffect(
          Schema.fromJsonString(
            Schema.Struct({
              ...Operation.Address.fields,
              connectionId: Schema.String,
              reservationId: Schema.String,
              owner: Schema.Unknown,
              media: Operation.MediaRef,
            }),
          ),
        )(decodeURIComponent(request.headers["x-chad-chat-media"] ?? ""))
        const row = rows.get(metadata.id)
        expect(row?.phase).toBe("Reserved")
        expect(metadata.reservationId).toBe(row?.reservationId)
        expect(metadata.owner).toEqual(owner)
        expect(metadata.workspaceId).toBe("workspace")
        expect(metadata.connectionId).toBe("discord")
        expect(request.headers["content-type"]).toBe("application/octet-stream")
        expect(metadata.media).toEqual({
          sha256: createHash("sha256").update(request.body.body).digest("hex"),
          bytes: request.body.body.byteLength,
        })
        uploads.push({ id: metadata.id, content: request.body.body })
        return HttpClientResponse.fromWeb(
          request,
          Response.json(metadata.media),
        )
      }
      const input: unknown = JSON.parse(
        new TextDecoder().decode(request.body.body),
      )
      expect(
        (yield* Schema.decodeUnknownEffect(
          Schema.Struct({ owner: Schema.Unknown }),
        )(input)).owner,
      ).toEqual(owner)
      const respond = (body: unknown, status = 200) =>
        HttpClientResponse.fromWeb(request, Response.json(body, { status }))
      switch (url.pathname) {
        case "/api/persistence/chat/post/content": {
          const body = yield* Schema.decodeUnknownEffect(Operation.PostContent)(
            input,
          )
          reads.push(body)
          const row = rows.get(body.id)
          expect(row?.phase).toBe("Reserved")
          expect(body.reservationId).toBe(row?.reservationId)
          expect(body.workspaceId).toBe("workspace")
          expect(body.connectionId).toBe("discord")
          const operation = row?.request.operation
          const file =
            operation?._tag === "post"
              ? operation.files?.[body.index]
              : undefined
          const stored = contents.get(`${body.id}/${body.index}`)
          if (stored === undefined)
            return respond({ private: "missing private file" }, 404)
          return HttpClientResponse.fromWeb(
            request,
            new Response(new Uint8Array(stored.content), {
              status: stored.status ?? 200,
              headers: {
                "content-type": "application/octet-stream",
                "x-chad-sha256": file?.media.sha256 ?? "",
              },
            }),
          )
        }
        case "/api/persistence/chat/deliveries": {
          const body = yield* Schema.decodeUnknownEffect(Operation.List)(input)
          lists.push(body)
          expect(body.phase).toBe("Pending")
          expect(body.workspaceId).toBe("workspace")
          expect(body.connectionId).toBe("discord")
          const items = [...rows.values()]
            .filter(
              (row) =>
                row.phase === "Pending" ||
                (includeReserved && row.phase === "Reserved"),
            )
            .filter(
              (row) => body.after === undefined || row.request.id > body.after,
            )
            .sort((a, b) => a.request.id.localeCompare(b.request.id))
          // Force the consumer across a page boundary even for a small fixture.
          const page = items.slice(0, 2)
          return respond({
            items: page,
            next: items.length > 2 ? page.at(-1)?.request.id : null,
          })
        }
        case "/api/persistence/chat/reserve": {
          const body = yield* Schema.decodeUnknownEffect(Operation.Reserve)(
            input,
          )
          reservations.push(body)
          const row = rows.get(body.id)
          if (row === undefined) throw new Error("Missing operation")
          if (unavailable.has(body.id) || row.phase !== "Pending")
            return respond({ _tag: "Unavailable", record: row })
          expect(body.expectedRevision).toBe(row.revision)
          const reserved: Operation.Record = {
            ...row,
            phase: "Reserved",
            revision: row.revision + 1,
            reservationId: body.reservationId,
          }
          rows.set(body.id, reserved)
          if (loseReservation) {
            loseReservation = false
            return respond({}, 503)
          }
          return respond({ _tag: "Granted", record: reserved })
        }
        case "/api/persistence/chat/complete": {
          const body = yield* Schema.decodeUnknownEffect(Operation.Complete)(
            input,
          )
          completions.push(body)
          const row = rows.get(body.id)
          if (row === undefined) throw new Error("Missing operation")
          expect(body.reservationId).toBe(row.reservationId)
          let phase: Operation.Record["phase"] = "Succeeded"
          if (body.result._tag === "Unknown") phase = "Unknown"
          if (body.result._tag === "Failed") phase = "Failed"
          const completed: Operation.Record = {
            ...row,
            phase,
            revision: row.revision + 1,
            result: body.result,
          }
          rows.set(body.id, completed)
          if (loseCompletion) {
            loseCompletion = false
            return respond({ error: "private provider detail" }, 503)
          }
          return respond(completed)
        }
        default:
          throw new Error("Unexpected endpoint")
      }
    }).pipe(Effect.orDie),
  )
  return {
    rows,
    completions,
    reservations,
    lists,
    uploads,
    contents,
    reads,
    unavailable,
    http,
    loseCompletion: () => {
      loseCompletion = true
    },
    loseReservation: () => {
      loseReservation = true
    },
    includeReserved: () => {
      includeReserved = true
    },
  }
}

const make = (
  chat: Chat.Chat["Service"],
  identity: "scoped" | "machine" = "scoped",
) =>
  Delivery.make({
    config:
      identity === "machine"
        ? {
            url: "https://cloud.invalid",
            machineId: "desktop",
            token: Redacted.make("connector-fixture"),
          }
        : {
            url: "https://cloud.invalid",
            connectorId: "hetzner",
            clientId: "hetzner-client",
            token: Redacted.make("connector-fixture"),
            ownershipGeneration: 4,
          },
    workspaceId: "workspace",
    connections: ["discord"],
    chats: {
      get: (connection) => {
        expect(connection).toBe("discord")
        return Effect.succeed(chat)
      },
    },
  })

test.each(["scoped", "machine"] as const)(
  "%s posts all verified files once and retries only the lost completion acknowledgement",
  async (identity) => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const chat = yield* Chat.Chat
        const fake = yield* ChatTest.ChatTest
        const thread = yield* fake.makeThread()
        const original = yield* chat.post(thread, { markdown: "original" })
        const bytes = [
          new Uint8Array([0, 255, 128, 17]),
          new Uint8Array([3, 0, 9]),
        ]
        const files = bytes.map((content, index) => ({
          name: `private-${index}-é.bin`,
          contentType: `application/x-private-${index}`,
          media: {
            sha256: createHash("sha256").update(content).digest("hex"),
            bytes: content.byteLength,
          },
        }))
        const state = cloud(
          [
            pending(
              "post",
              {
                _tag: "post",
                markdown: "with files",
                files,
                replyTo: { messageId: original.id },
                actions: [{ _tag: "Button", id: "action", label: "Continue" }],
              },
              thread.id,
            ),
          ],
          identity,
        )
        bytes.forEach((content, index) =>
          state.contents.set(`post/${index}`, { content }),
        )
        const native = Chat.Chat.of({
          ...chat,
          post: Effect.fnUntraced(function* (address, content) {
            expect(state.reads.map((read) => read.index)).toEqual([0, 1])
            expect(content).toEqual({
              markdown: "with files",
              replyTo: { messageId: original.id },
              actions: [{ _tag: "Button", id: "action", label: "Continue" }],
              files: files.map((file, index) => ({
                name: file.name,
                contentType: file.contentType,
                content: bytes[index],
              })),
            })
            return yield* chat.post(address, content)
          }),
        })
        yield* Effect.gen(function* () {
          const delivery = yield* make(native, identity)
          state.loseCompletion()
          expect((yield* Effect.result(delivery.flush()))._tag).toBe("Failure")
          yield* delivery.flush()
          yield* delivery.flush()
          expect(state.completions[1]).toEqual(state.completions[0])
          expect(state.rows.get("post")?.result?._tag).toBe("post")
          expect(state.reads).toHaveLength(2)
          expect(
            (yield* fake.calls).filter((call) => call.op === "post"),
          ).toHaveLength(2)
        }).pipe(Effect.provideService(HttpClient.HttpClient, state.http))
      }).pipe(Effect.provide(ChatTest.layer({ platform: "discord" }))),
    )
  },
)

test.each(["corrupt", "unavailable", "forbidden"] as const)(
  "a %s second outbound file fails before any provider invocation",
  async (failure) => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const chat = yield* Chat.Chat
        const fake = yield* ChatTest.ChatTest
        const bytes = new Uint8Array([0, 255, 128])
        const file = {
          name: "private.bin",
          contentType: "application/octet-stream",
          media: {
            sha256: createHash("sha256").update(bytes).digest("hex"),
            bytes: bytes.byteLength,
          },
        }
        const state = cloud([
          pending("post", {
            _tag: "post",
            markdown: "never sent",
            files: [file, file],
          }),
        ])
        state.contents.set("post/0", { content: bytes })
        if (failure !== "unavailable")
          state.contents.set("post/1", {
            content: new Uint8Array([1, 2, 3]),
            ...(failure === "forbidden" ? { status: 403 } : {}),
          })
        yield* Effect.gen(function* () {
          const delivery = yield* make(chat)
          state.loseCompletion()
          expect((yield* Effect.result(delivery.flush()))._tag).toBe("Failure")
          yield* delivery.flush()
          expect(state.reads.map((read) => read.index)).toEqual([0, 1])
          expect(yield* fake.calls).toEqual([])
          expect(state.rows.get("post")?.result).toEqual({
            _tag: "Failed",
            reason: "InvalidResponse",
            retry: "denied",
          })
          expect(state.completions[1]).toEqual(state.completions[0])
          expect(JSON.stringify(state.completions)).not.toContain("private")
        }).pipe(Effect.provideService(HttpClient.HttpClient, state.http))
      }).pipe(Effect.provide(ChatTest.layer({ platform: "discord" }))),
    )
  },
)

test("interrupted file preparation settles Failed without invoking the provider or repeating the read", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const chat = yield* Chat.Chat
      const fake = yield* ChatTest.ChatTest
      const started = yield* Deferred.make<void>()
      const state = cloud([
        pending("interrupted-media", {
          _tag: "post",
          markdown: "never sent",
          files: [
            {
              name: "private.bin",
              contentType: "application/octet-stream",
              media: { sha256: "0".repeat(64), bytes: 1 },
            },
          ],
        }),
      ])
      let reads = 0
      const http = HttpClient.make((request, url) => {
        if (url.pathname !== "/api/persistence/chat/post/content")
          return state.http.execute(request)
        reads++
        return Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
        )
      })
      yield* Effect.gen(function* () {
        const delivery = yield* make(chat)
        state.loseCompletion()
        const fiber = yield* Effect.forkChild(delivery.flush())
        yield* Deferred.await(started)
        yield* Fiber.interrupt(fiber)
        yield* delivery.flush()
        expect(reads).toBe(1)
        expect(yield* fake.calls).toEqual([])
        expect(state.rows.get("interrupted-media")?.result).toEqual({
          _tag: "Failed",
          reason: "InvalidResponse",
          retry: "denied",
        })
        expect(state.completions[1]).toEqual(state.completions[0])
      }).pipe(Effect.provideService(HttpClient.HttpClient, http))
    }).pipe(Effect.provide(ChatTest.layer({ platform: "discord" }))),
  )
})

test.each(["workspaceId", "connectionId"] as const)(
  "a post outside its %s scope is never prepared or dispatched",
  async (field) => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const chat = yield* Chat.Chat
        const fake = yield* ChatTest.ChatTest
        const row = pending("wrong-scope", {
          _tag: "post",
          markdown: "never sent",
          files: [
            {
              name: "private.bin",
              contentType: "application/octet-stream",
              media: { sha256: "0".repeat(64), bytes: 1 },
            },
          ],
        })
        const state = cloud([
          {
            ...row,
            request: {
              ...row.request,
              target: { ...row.request.target, [field]: "unrelated" },
            },
          },
        ])
        yield* Effect.gen(function* () {
          const delivery = yield* make(chat)
          expect((yield* Effect.result(delivery.flush()))._tag).toBe("Failure")
          expect(state.reads).toEqual([])
          expect(state.reservations).toEqual([])
          expect(state.completions).toEqual([])
          expect(yield* fake.calls).toEqual([])
        }).pipe(Effect.provideService(HttpClient.HttpClient, state.http))
      }).pipe(Effect.provide(ChatTest.layer({ platform: "discord" }))),
    )
  },
)

test("native chat operations reserve before dispatch, project dates, and retry only lost completion acknowledgements", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const chat = yield* Chat.Chat
      const fake = yield* ChatTest.ChatTest
      const thread = yield* fake.makeThread()
      const original = yield* chat.post(thread, { markdown: "original" })
      const state = cloud([
        pending(
          "a-post",
          {
            _tag: "post",
            markdown: "new",
            replyTo: { messageId: original.id },
            actions: [{ _tag: "Button", id: "new-action", label: "New" }],
          },
          thread.id,
        ),
        pending(
          "b-edit",
          {
            _tag: "edit",
            messageId: original.id,
            markdown: "edited",
            actions: [{ _tag: "Button", id: "edit-action", label: "Edited" }],
          },
          thread.id,
        ),
        pending(
          "c-fetch",
          { _tag: "fetchMessage", messageId: original.id },
          thread.id,
        ),
        pending("d-thread", { _tag: "getThread" }, thread.id),
        pending(
          "e-delete",
          { _tag: "delete", messageId: original.id },
          thread.id,
        ),
      ])
      const native = Chat.Chat.of({
        ...chat,
        post: Effect.fnUntraced(function* (address, content) {
          expect(state.rows.get("a-post")?.phase).toBe("Reserved")
          expect(content.actions).toEqual([
            { _tag: "Button", id: "new-action", label: "New" },
          ])
          return yield* chat.post(address, content)
        }),
        edit: Effect.fnUntraced(function* (address, messageId, content) {
          expect(state.rows.get("b-edit")?.phase).toBe("Reserved")
          expect(content.actions).toEqual([
            { _tag: "Button", id: "edit-action", label: "Edited" },
          ])
          yield* chat.edit(address, messageId, content)
        }),
        getThread: () =>
          Effect.succeed({
            thread,
            kind: "channel",
            createdAt: DateTime.makeUnsafe(1234),
            raw: {},
          }),
      })
      yield* Effect.gen(function* () {
        const delivery = yield* make(native)
        state.loseCompletion()
        const failed = yield* Effect.result(delivery.flush())
        expect(failed._tag).toBe("Failure")
        expect(
          (yield* fake.calls).filter((call) => call.op === "post"),
        ).toHaveLength(2)
        yield* Effect.all([delivery.flush(), delivery.flush()], {
          concurrency: "unbounded",
        })
        expect(state.completions[1]).toEqual(state.completions[0])
        expect(state.reservations).toHaveLength(5)
        expect(
          new Set(state.reservations.map((body) => body.reservationId)).size,
        ).toBe(5)
        expect(state.rows.get("a-post")?.result).toMatchObject({
          _tag: "post",
          timestamp: expect.any(Number),
          thread,
        })
        expect(state.rows.get("b-edit")?.result).toEqual({ _tag: "edit" })
        expect(state.rows.get("c-fetch")?.result).toMatchObject({
          _tag: "fetchMessage",
          message: {
            text: "edited",
            timestamp: DateTime.toEpochMillis(original.timestamp),
          },
        })
        expect(state.rows.get("d-thread")?.result).toEqual({
          _tag: "getThread",
          info: { thread, kind: "channel", createdAt: 1234, raw: {} },
        })
        expect(state.rows.get("e-delete")?.result).toEqual({ _tag: "delete" })
        const messages = yield* fake.messages(thread)
        expect(messages.map((message) => message.text)).toEqual(["new"])
        expect(messages[0]?.replyTo?.messageId).toBe(original.id)
        expect(
          (yield* fake.calls).filter((call) => call.op === "post"),
        ).toHaveLength(2)
      }).pipe(Effect.provideService(HttpClient.HttpClient, state.http))
    }).pipe(Effect.provide(ChatTest.layer({ platform: "discord" }))),
  )
})

test("conversation reads preserve exclusive pagination and Discord parent or forum openers", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const chat = yield* Chat.Chat
      const fake = yield* ChatTest.ChatTest
      const thread = yield* fake.makeThread()
      const messages = []
      for (const text of ["first", "second", "third", "fourth"])
        messages.push(yield* chat.post(thread, { markdown: text }))
      const first = messages[0]
      const third = messages[2]
      if (first === undefined || third === undefined)
        throw new Error("Missing fixture messages")
      const state = cloud([
        pending(
          "a-backward",
          { _tag: "history", direction: "backward", limit: 2 },
          thread.id,
        ),
        pending(
          "b-forward",
          {
            _tag: "history",
            direction: "forward",
            from: first.id,
            limit: 2,
          },
          thread.id,
        ),
        pending(
          "c-last",
          {
            _tag: "history",
            direction: "backward",
            from: third.id,
            limit: 2,
          },
          thread.id,
        ),
        pending("d-parent", { _tag: "opener" }, "parent-opener"),
        pending("e-forum", { _tag: "opener" }, "forum-opener"),
        pending("f-missing", { _tag: "opener" }, "missing"),
        pending(
          "g-parent-history",
          { _tag: "history", direction: "forward", limit: 2 },
          "parent-opener",
        ),
        pending(
          "h-bytes",
          { _tag: "history", direction: "forward", limit: 2 },
          "large",
        ),
        pending(
          "i-bytes-last",
          {
            _tag: "history",
            direction: "forward",
            from: "large-one",
            limit: 2,
          },
          "large",
        ),
        ...["duplicate", "cursor", "wrong-thread"].map((id) =>
          pending(
            `invalid-${id}`,
            { _tag: "history", direction: "forward", from: "cursor", limit: 2 },
            id,
          ),
        ),
        pending("invalid-opener", { _tag: "opener" }, "wrong-opener"),
      ])
      const parent = { platform: "discord", id: "parent-channel" }
      const message = (
        id: string,
        address: ChatMessage.ChatMessage["thread"],
      ): ChatMessage.ChatMessage => ({
        id,
        thread: address,
        author: { id: "author", isBot: false, isSelf: false },
        text: id,
        mentions: [],
        attachments: [],
        timestamp: DateTime.makeUnsafe(1234),
        raw: {},
      })
      const parentOpener = message("parent-opener", parent)
      const native = Chat.Chat.of({
        ...chat,
        getThread: (address) =>
          Effect.succeed({ thread: address, kind: "thread", parent, raw: {} }),
        opener: (address) => {
          if (address.id === "missing") return Effect.succeedNone
          if (address.id === "wrong-opener")
            return Effect.succeedSome(message("different-id", address))
          return Effect.succeedSome(
            address.id === "parent-opener"
              ? parentOpener
              : message(address.id, address),
          )
        },
        history: (address, options) => {
          if (address.id === "large") {
            const large = ["large-one", "large-two"].map((id) => ({
              ...message(id, address),
              text: "é".repeat(9000),
            }))
            return Stream.fromIterable(
              options.from === "large-one" ? large.slice(1) : large,
            )
          }
          if (address.id === "parent-opener")
            return Stream.fromIterable([
              parentOpener,
              message("reply", address),
            ])
          if (address.id === "duplicate")
            return Stream.fromIterable([
              message("repeat", address),
              message("repeat", address),
            ])
          if (address.id === "cursor")
            return Stream.succeed(message("cursor", address))
          if (address.id === "wrong-thread")
            return Stream.succeed(message("not-the-opener", parent))
          return chat.history(address, options)
        },
      })
      yield* Effect.gen(function* () {
        yield* (yield* make(native)).flush()
        expect(state.rows.get("a-backward")?.result).toMatchObject({
          _tag: "history",
          messages: [{ text: "fourth" }, { text: "third" }],
          next: third.id,
        })
        expect(state.rows.get("b-forward")?.result).toMatchObject({
          _tag: "history",
          messages: [{ text: "second" }, { text: "third" }],
          next: third.id,
        })
        expect(state.rows.get("c-last")?.result).toMatchObject({
          _tag: "history",
          messages: [{ text: "second" }, { text: "first" }],
          next: null,
        })
        expect(state.rows.get("d-parent")?.result).toMatchObject({
          _tag: "opener",
          parent,
          message: { id: "parent-opener", thread: parent, timestamp: 1234 },
        })
        expect(state.rows.get("e-forum")?.result).toMatchObject({
          _tag: "opener",
          parent,
          message: {
            id: "forum-opener",
            thread: { platform: "discord", id: "forum-opener" },
          },
        })
        expect(state.rows.get("f-missing")?.result).toEqual({
          _tag: "opener",
          parent,
          message: null,
        })
        expect(state.rows.get("g-parent-history")?.result).toMatchObject({
          _tag: "history",
          messages: [{ id: "parent-opener", thread: parent }, { id: "reply" }],
          next: null,
        })
        for (const [id, messageId, next] of [
          ["h-bytes", "large-one", "large-one"],
          ["i-bytes-last", "large-two", null],
        ] as const) {
          const page = state.rows.get(id)?.result
          expect(page?._tag).toBe("history")
          if (page?._tag === "history") {
            expect(page.messages.map((message) => message.id)).toEqual([
              messageId,
            ])
            expect(
              page.messages.every(
                (message) => message.text === "é".repeat(9000),
              ),
            ).toBe(true)
            expect(page.next).toBe(next)
          }
        }
        for (const id of ["duplicate", "cursor", "wrong-thread", "opener"])
          expect(state.rows.get(`invalid-${id}`)?.result).toEqual({
            _tag: "Failed",
            reason: "InvalidResponse",
            retry: "denied",
          })
      }).pipe(Effect.provideService(HttpClient.HttpClient, state.http))
    }).pipe(Effect.provide(ChatTest.layer({ platform: "discord" }))),
  )
})

test("Unavailable and inherited Reserved operations are untouched, including a lost reserve response and restart", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const chat = yield* Chat.Chat
      const fake = yield* ChatTest.ChatTest
      const inherited: Operation.Record = {
        ...pending("inherited", { _tag: "post", markdown: "never" }),
        phase: "Reserved",
        reservationId: "other-connector",
      }
      const state = cloud([
        inherited,
        pending("lost", { _tag: "post", markdown: "never" }),
        pending("unavailable", { _tag: "post", markdown: "never" }),
      ])
      state.includeReserved()
      state.unavailable.add("unavailable")
      state.loseReservation()
      yield* Effect.gen(function* () {
        const delivery = yield* make(chat)
        expect((yield* Effect.result(delivery.flush()))._tag).toBe("Failure")
        const restarted = yield* make(chat)
        yield* restarted.flush()
        expect(yield* fake.calls).toEqual([])
        expect(state.completions).toEqual([])
        expect(state.rows.get("inherited")).toEqual(inherited)
        expect(state.rows.get("lost")?.phase).toBe("Reserved")
        expect(state.reservations.map((body) => body.id)).toEqual([
          "lost",
          "unavailable",
        ])
      }).pipe(Effect.provideService(HttpClient.HttpClient, state.http))
    }).pipe(Effect.provide(ChatTest.layer({ platform: "discord" }))),
  )
})

test("provider failures carry only classifications and retry hints, with native adapter retries disabled", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const chat = yield* Chat.Chat
      const fake = yield* ChatTest.ChatTest
      const state = cloud([
        pending("rate-limit", { _tag: "post", markdown: "message" }),
      ])
      const secret = "provider-token-must-not-escape"
      yield* fake.failNext(
        "post",
        new ChatError.RateLimited({
          retryAfter: Duration.millis(1200),
          cause: secret,
          detail: secret,
        }),
      )
      yield* Effect.gen(function* () {
        const delivery = yield* make(chat)
        yield* delivery.flush()
        yield* delivery.flush()
        expect(state.rows.get("rate-limit")?.result).toEqual({
          _tag: "Failed",
          reason: "RateLimited",
          retry: "retry",
          retryAfterMs: 1200,
        })
        expect(yield* fake.calls).toHaveLength(1)
        expect(JSON.stringify(state.completions)).not.toContain(secret)
        expect(JSON.stringify(state.completions)).not.toContain("cause")
        expect(JSON.stringify(state.completions)).not.toContain("detail")
      }).pipe(Effect.provideService(HttpClient.HttpClient, state.http))
    }).pipe(Effect.provide(ChatTest.layer({ platform: "discord" }))),
  )
})

test.each(["post", "download"] as const)(
  "an interrupted %s never repeats its provider call after a lost completion",
  async (operation) => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const chat = yield* Chat.Chat
        const started = yield* Deferred.make<void>()
        let sends = 0
        const content = new Uint8Array([0, 255, 3])
        const state = cloud([
          pending(
            "interrupted",
            operation === "post"
              ? {
                  _tag: "post",
                  markdown: "message",
                  files: [
                    {
                      name: "private.bin",
                      contentType: "application/octet-stream",
                      media: {
                        sha256: createHash("sha256")
                          .update(content)
                          .digest("hex"),
                        bytes: content.byteLength,
                      },
                    },
                  ],
                }
              : {
                  _tag: "download",
                  threadId: "channel",
                  messageId: "message",
                  attachmentId: "message/file",
                  maxBytes: 5,
                },
          ),
        ])
        state.contents.set("interrupted/0", { content })
        state.loseCompletion()
        const native = Chat.Chat.of({
          ...chat,
          post: Effect.fnUntraced(function* () {
            sends++
            yield* Deferred.succeed(started, undefined)
            return yield* Effect.never
          }),
          fetchMessage: (thread, id) =>
            Effect.succeed({
              id,
              thread,
              author: { id: "owner", isBot: false, isSelf: false },
              text: "",
              mentions: [],
              attachments: [{ id: `${id}/file` }],
              timestamp: DateTime.makeUnsafe(1),
              raw: {},
            }),
          download: () =>
            Stream.unwrap(
              Effect.gen(function* () {
                sends++
                yield* Deferred.succeed(started, undefined)
                return yield* Effect.never
              }),
            ),
        })
        yield* Effect.gen(function* () {
          const delivery = yield* make(native)
          const fiber = yield* Effect.forkChild(delivery.flush())
          yield* Deferred.await(started)
          yield* Fiber.interrupt(fiber)
          yield* delivery.flush()
          expect(sends).toBe(1)
          expect(state.reads).toHaveLength(operation === "post" ? 1 : 0)
          expect(state.rows.get("interrupted")?.result).toEqual(
            operation === "post"
              ? {
                  _tag: "Unknown",
                }
              : { _tag: "Failed", reason: "InvalidResponse", retry: "denied" },
          )
          expect(state.uploads).toEqual([])
          expect(state.completions).toHaveLength(2)
          expect(state.completions[1]).toEqual(state.completions[0])
        }).pipe(Effect.provideService(HttpClient.HttpClient, state.http))
      }).pipe(Effect.provide(ChatTest.layer({ platform: "discord" }))),
    )
  },
)

test.each([
  "oversized-read",
  "invalid-write",
  "wrong-thread-read",
  "wrong-thread-write",
  "defect",
] as const)("%s provider outcome is replaced safely", async (mode) => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const chat = yield* Chat.Chat
      const read = mode === "oversized-read" || mode === "wrong-thread-read"
      const state = cloud([
        pending(
          "invalid",
          read ? { _tag: "getThread" } : { _tag: "post", markdown: "message" },
        ),
      ])
      const native = Chat.Chat.of({
        ...chat,
        getThread: () =>
          Effect.succeed({
            thread: {
              platform: "discord",
              id: mode === "wrong-thread-read" ? "elsewhere" : "channel",
            },
            kind: "channel",
            raw: mode === "oversized-read" ? { text: "x".repeat(40_000) } : {},
          }),
        post: () =>
          mode === "defect"
            ? Effect.die("private provider defect")
            : Effect.succeed({
                id: mode === "invalid-write" ? "" : "posted",
                thread: {
                  platform: "discord",
                  id: mode === "wrong-thread-write" ? "elsewhere" : "channel",
                },
                timestamp: DateTime.makeUnsafe(1),
              }),
      })
      yield* Effect.gen(function* () {
        const delivery = yield* make(native)
        yield* delivery.flush()
        expect(state.rows.get("invalid")?.result).toEqual(
          read
            ? { _tag: "Failed", reason: "InvalidResponse", retry: "denied" }
            : { _tag: "Unknown" },
        )
        expect(JSON.stringify(state.completions)).not.toContain(
          "private provider defect",
        )
      }).pipe(Effect.provideService(HttpClient.HttpClient, state.http))
    }).pipe(Effect.provide(ChatTest.layer({ platform: "discord" }))),
  )
})

test.each(["scoped", "machine"] as const)(
  "%s reserved downloads keep exact private bytes, permit only the opener parent, and never repeat after a lost acknowledgement",
  async (identity) => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const chat = yield* Chat.Chat
        const content = new Uint8Array([0, 255, 128, 3, 17])
        const download = (
          id: string,
          threadId = "channel",
          messageId = id,
          attachmentId = `${messageId}/file`,
        ) =>
          pending(id, {
            _tag: "download",
            threadId,
            messageId,
            attachmentId,
            maxBytes: 5,
          })
        const state = cloud(
          [
            download("a-valid"),
            download("b-parent", "parent", "channel"),
            download("c-empty"),
            download("d-forum", "channel", "channel"),
            download("deny-parent-message", "parent", "private-message"),
            download("deny-unrelated", "unrelated", "channel"),
            download("deny-attachment", "channel", "other", "unrelated/file"),
            ...[
              "wrong-message",
              "wrong-thread",
              "missing-file",
              "declared-large",
              "stream-large",
              "defect",
              "uncertain-read",
            ].map((id) => download(id)),
            {
              ...download("z-inherited"),
              phase: "Reserved",
              reservationId: "other-owner",
            },
          ],
          identity,
        )
        state.includeReserved()
        const fetched: Array<string> = []
        const downloaded: Array<string> = []
        const native = Chat.Chat.of({
          ...chat,
          getThread: (thread) =>
            Effect.succeed({
              thread,
              kind: "thread",
              parent: { platform: "discord", id: "parent" },
              raw: {},
            }),
          fetchMessage: (thread, id) => {
            fetched.push(`${thread.id}/${id}`)
            const size = id === "declared-large" ? 6 : 0
            return Effect.succeed({
              id: id === "wrong-message" ? "different" : id,
              thread:
                id === "wrong-thread"
                  ? { platform: "discord", id: "unrelated" }
                  : thread,
              author: { id: "author", isBot: false, isSelf: false },
              text: "",
              mentions: [],
              attachments:
                id === "missing-file" ? [] : [{ id: `${id}/file`, size }],
              timestamp: DateTime.makeUnsafe(1),
              raw: {},
            })
          },
          download: (thread, attachment, options) => {
            expect(options.maxBytes).toBe(5)
            downloaded.push(`${thread.id}/${attachment.id}`)
            if (attachment.id === "defect/file")
              return Stream.die("private download defect")
            if (attachment.id === "uncertain-read/file")
              return Stream.fail(
                new ChatError.ChatError({
                  platform: "discord",
                  op: "download",
                  reason: new ChatError.Unknown({
                    cause: "private download detail",
                  }),
                }),
              )
            if (attachment.id === "c-empty/file") return Stream.empty
            return Stream.fromIterable([
              content.subarray(0, 2),
              content.subarray(2),
              ...(attachment.id === "stream-large/file"
                ? [new Uint8Array([9])]
                : []),
            ])
          },
        })
        yield* Effect.gen(function* () {
          const delivery = yield* make(native, identity)
          state.loseCompletion()
          expect((yield* Effect.result(delivery.flush()))._tag).toBe("Failure")
          expect(downloaded).toEqual(["channel/a-valid/file"])
          expect(state.uploads).toHaveLength(1)
          yield* delivery.flush()
          expect(state.completions[1]).toEqual(state.completions[0])
          expect(state.uploads.map((item) => item.id)).toEqual([
            "a-valid",
            "b-parent",
            "c-empty",
            "d-forum",
          ])
          expect(state.uploads[0]?.content).toEqual(content)
          expect(state.uploads[1]?.content).toEqual(content)
          expect(state.uploads[2]?.content).toEqual(new Uint8Array())
          expect(
            downloaded.filter((id) => id === "channel/a-valid/file"),
          ).toHaveLength(1)
          expect(downloaded).toContain("parent/channel/file")
          expect(downloaded).toContain("channel/channel/file")
          expect(fetched).not.toContain("parent/private-message")
          expect(fetched).not.toContain("unrelated/channel")
          expect(fetched).not.toContain("channel/other")
          expect(fetched).not.toContain("channel/z-inherited")
          expect(state.rows.get("z-inherited")?.phase).toBe("Reserved")
          for (const id of [
            "deny-parent-message",
            "deny-unrelated",
            "deny-attachment",
          ])
            expect(state.rows.get(id)?.result).toEqual({
              _tag: "Failed",
              reason: "InvalidRequest",
              retry: "denied",
            })
          for (const id of [
            "wrong-message",
            "wrong-thread",
            "missing-file",
            "defect",
            "uncertain-read",
          ])
            expect(state.rows.get(id)?.result).toEqual({
              _tag: "Failed",
              reason: "InvalidResponse",
              retry: "denied",
            })
          for (const id of ["declared-large", "stream-large"])
            expect(state.rows.get(id)?.result).toEqual({
              _tag: "Failed",
              reason: "TooLarge",
              retry: "denied",
            })
          const result = state.rows.get("a-valid")?.result
          expect(result).toEqual({
            _tag: "download",
            media: {
              sha256: createHash("sha256").update(content).digest("hex"),
              bytes: 5,
            },
          })
          expect(
            Schema.is(
              Operation.resultFor(
                pending("limit", {
                  _tag: "download",
                  threadId: "channel",
                  messageId: "message",
                  attachmentId: "message/file",
                  maxBytes: 4,
                }).request,
              ),
            )(result),
          ).toBe(false)
          expect(
            Schema.is(
              Operation.resultFor(
                pending("tag", { _tag: "getThread" }).request,
              ),
            )(result),
          ).toBe(false)
          expect(JSON.stringify(state.completions)).not.toContain(
            "private download defect",
          )
        }).pipe(Effect.provideService(HttpClient.HttpClient, state.http))
      }).pipe(Effect.provide(ChatTest.layer({ platform: "discord" }))),
    )
  },
)
