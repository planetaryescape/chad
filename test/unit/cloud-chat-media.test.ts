import { createHash } from "node:crypto"
import { Effect, Redacted, Result, Schema } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { expect, test } from "vitest"
import * as Upload from "../../src/cloud-connectors/ChatMedia.ts"
import * as Chat from "../../src/cloud-connectors/ChatOperation.ts"
import * as Content from "../../src/executor/ChatMedia.ts"

const execution = {
  sessionId: "session",
  requestKey: "request",
  turnId: "turn",
  attemptId: "attempt",
  machine: { machineId: "desktop", incarnationId: "incarnation" },
}
const get = { workspaceId: "workspace", id: "download-é📎%2F", execution }
const record: Chat.Record = {
  request: {
    version: 1,
    id: get.id,
    execution,
    target: {
      workspaceId: "workspace",
      connectionId: "discord",
      threadId: "thread",
      actorId: "owner",
    },
    operation: {
      _tag: "download",
      threadId: "thread",
      messageId: "message",
      attachmentId: "message/file",
      maxBytes: 5,
    },
  },
  phase: "Reserved",
  revision: 2,
  reservationId: "reservation",
  result: null,
}
const content = new Uint8Array([0, 255, 128, 3, 17])
const ref = (bytes: Uint8Array): Chat.MediaRef => ({
  sha256: createHash("sha256").update(bytes).digest("hex"),
  bytes: bytes.byteLength,
})

test("upload transport binds binary integrity to its reservation and rejects mismatched refs and non-downloads", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      let response: unknown = ref(content)
      let status = 200
      let calls = 0
      const http = HttpClient.make((request, url) =>
        Effect.sync(() => {
          calls++
          expect(url.pathname).toBe("/api/persistence/chat/media/upload")
          expect(request.headers.authorization).toBe("Bearer connector-secret")
          expect(request.headers["x-chad-client-id"]).toBe("client")
          expect(request.headers["x-chad-machine-id"]).toBeUndefined()
          expect(request.headers["content-type"]).toBe(
            "application/octet-stream",
          )
          expect(request.body._tag).toBe("Uint8Array")
          if (request.body._tag !== "Uint8Array")
            throw new Error("Expected bytes")
          expect(request.body.body).toEqual(content)
          const header = request.headers["x-chad-chat-media"] ?? "null"
          expect(header).toMatch(/^[\x20-\x7e]+$/)
          expect(JSON.parse(decodeURIComponent(header))).toEqual({
            owner: {
              workspaceId: "workspace",
              connectorId: "hetzner",
              ownershipGeneration: 4,
            },
            workspaceId: "workspace",
            id: get.id,
            connectionId: "discord",
            reservationId: "reservation",
            media: ref(content),
          })
          return HttpClientResponse.fromWeb(
            request,
            Response.json(response, { status }),
          )
        }),
      )
      yield* Effect.gen(function* () {
        const upload = yield* Upload.make({
          url: "https://cloud.invalid",
          connectorId: "hetzner",
          clientId: "client",
          token: Redacted.make("connector-secret"),
          ownershipGeneration: 4,
        })
        expect(yield* upload(record, content)).toEqual(ref(content))
        for (const bad of [
          { ...ref(content), bytes: 4 },
          { ...ref(content), sha256: "0".repeat(64) },
          { sha256: "BAD", bytes: 5 },
        ]) {
          response = bad
          const result = yield* Effect.result(upload(record, content))
          expect(Result.isFailure(result) && result.failure.reason).toBe(
            "InvalidResponse",
          )
        }
        status = 403
        response = { private: "provider URL and token" }
        const rejected = yield* Effect.result(upload(record, content))
        expect(Result.isFailure(rejected) && rejected.failure.reason).toBe(
          "Rejected",
        )
        expect(JSON.stringify(rejected)).not.toContain("provider URL")
        const before = calls
        for (const input of [
          { ...record, phase: "Pending" as const, reservationId: null },
          {
            ...record,
            request: {
              ...record.request,
              operation: { _tag: "getThread" as const },
            },
          },
        ]) {
          const result = yield* Effect.result(upload(input, content))
          expect(Result.isFailure(result) && result.failure.reason).toBe(
            "InvalidInput",
          )
        }
        const oversized = yield* Effect.result(
          upload(record, new Uint8Array(6)),
        )
        expect(Result.isFailure(oversized) && oversized.failure.reason).toBe(
          "InvalidInput",
        )
        expect(calls).toBe(before)
      }).pipe(Effect.provideService(HttpClient.HttpClient, http))
    }),
  )
})

test.each(["scoped", "machine"] as const)(
  "%s post media reads bind reservation and identity, verify streamed integrity, and redact failures",
  async (identity) => {
    await Effect.runPromise(
      Effect.gen(function* () {
        let body = content
        let expected = ref(content)
        let length: string | undefined = "5"
        let digest = expected.sha256
        let contentType = "application/octet-stream"
        let status = 200
        let broken = false
        let calls = 0
        const post = (): Chat.Record => ({
          ...record,
          request: {
            ...record.request,
            operation: {
              _tag: "post",
              markdown: "files",
              files: [
                {
                  name: "private.bin",
                  contentType: "application/octet-stream",
                  media: expected,
                },
              ],
            },
          },
        })
        const http = HttpClient.make((request, url) =>
          Effect.sync(() => {
            calls++
            expect(url.pathname).toBe("/api/persistence/chat/post/content")
            expect(request.headers.authorization).toBe(
              "Bearer connector-secret",
            )
            expect(request.headers["x-chad-client-id"]).toBe(
              identity === "scoped" ? "client" : undefined,
            )
            expect(request.headers["x-chad-machine-id"]).toBe(
              identity === "machine" ? "desktop" : undefined,
            )
            if (request.body._tag !== "Uint8Array")
              throw new Error("Expected JSON")
            expect(
              JSON.parse(new TextDecoder().decode(request.body.body)),
            ).toEqual({
              owner: {
                workspaceId: "workspace",
                connectorId: identity === "scoped" ? "hetzner" : "desktop",
                ...(identity === "scoped" ? { ownershipGeneration: 4 } : {}),
              },
              workspaceId: "workspace",
              id: get.id,
              connectionId: "discord",
              reservationId: "reservation",
              index: 0,
            })
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    if (broken)
                      return controller.error(new Error("private stream error"))
                    controller.enqueue(body.subarray(0, 2))
                    controller.enqueue(body.subarray(2))
                    controller.close()
                  },
                }),
                {
                  status,
                  headers: {
                    "content-type": contentType,
                    "x-chad-sha256": digest,
                    ...(length === undefined
                      ? {}
                      : { "content-length": length }),
                  },
                },
              ),
            )
          }),
        )
        yield* Effect.gen(function* () {
          const config =
            identity === "scoped"
              ? {
                  url: "https://cloud.invalid",
                  clientId: "client",
                  connectorId: "hetzner",
                  token: Redacted.make("connector-secret"),
                  ownershipGeneration: 4,
                }
              : {
                  url: "https://cloud.invalid",
                  machineId: "desktop",
                  token: Redacted.make("connector-secret"),
                }
          const read = yield* Upload.makeReader(config)
          // A constructed connector must not silently become a later owner.
          if ("clientId" in config) {
            config.clientId = "later-client"
            config.connectorId = "later-owner"
            config.ownershipGeneration = 5
          } else config.machineId = "later-machine"
          expect(yield* read(post(), 0)).toEqual(content)
          for (const failure of [
            "short",
            "long",
            "corrupt",
            "length",
            "digest",
            "type",
            "stream",
          ] as const) {
            body = content
            length = "5"
            digest = expected.sha256
            contentType = "application/octet-stream"
            broken = false
            switch (failure) {
              case "short":
                body = content.subarray(0, 4)
                break
              case "long":
                body = new Uint8Array([...content, 1])
                break
              case "corrupt":
                body = new Uint8Array([1, 2, 3, 4, 5])
                break
              case "length":
                length = "4"
                break
              case "digest":
                digest = "0".repeat(64)
                break
              case "type":
                contentType = "application/json"
                break
              case "stream":
                broken = true
                break
            }
            const result = yield* Effect.result(read(post(), 0))
            expect(Result.isFailure(result) && result.failure.reason).toBe(
              "InvalidResponse",
            )
            expect(JSON.stringify(result)).not.toContain("private stream error")
          }
          broken = false
          body = content
          digest = expected.sha256
          length = undefined
          expect(yield* read(post(), 0)).toEqual(content)
          body = new Uint8Array()
          expected = ref(body)
          digest = expected.sha256
          expect(yield* read(post(), 0)).toEqual(body)
          const before = calls
          for (const index of [-1, 1, 10, 0.5]) {
            const result = yield* Effect.result(read(post(), index))
            expect(Result.isFailure(result) && result.failure.reason).toBe(
              "InvalidInput",
            )
          }
          const invalid = yield* Effect.result(read(record, 0))
          expect(Result.isFailure(invalid) && invalid.failure.reason).toBe(
            "InvalidInput",
          )
          const unreserved = yield* Effect.result(
            read(
              { ...post(), phase: "Pending", reservationId: null, revision: 1 },
              0,
            ),
          )
          expect(
            Result.isFailure(unreserved) && unreserved.failure.reason,
          ).toBe("InvalidInput")
          expect(calls).toBe(before)
          status = 403
          body = new TextEncoder().encode("private provider diagnostics")
          const rejected = yield* Effect.result(read(post(), 0))
          expect(Result.isFailure(rejected) && rejected.failure.reason).toBe(
            "Rejected",
          )
          expect(JSON.stringify(rejected)).not.toContain("private provider")
        }).pipe(Effect.provideService(HttpClient.HttpClient, http))
      }),
    )
  },
)

test("machine media reads verify headers, streamed length and digest, including empty content, without leaking rejected bodies", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      let body = content
      let expected = ref(body)
      let length: string | undefined = String(expected.bytes)
      let digest = expected.sha256
      let status = 200
      let calls = 0
      const http = HttpClient.make((request, url) =>
        Effect.sync(() => {
          calls++
          expect(url.pathname).toBe("/api/persistence/chat/media/content")
          expect(request.headers.authorization).toBe("Bearer machine-secret")
          expect(request.headers["x-chad-machine-id"]).toBe("desktop")
          expect(request.headers["x-chad-client-id"]).toBeUndefined()
          if (request.body._tag !== "Uint8Array")
            throw new Error("Expected JSON")
          expect(
            JSON.parse(new TextDecoder().decode(request.body.body)),
          ).toEqual(get)
          return HttpClientResponse.fromWeb(
            request,
            new Response(new Uint8Array(body), {
              status,
              headers: {
                "content-type": "application/octet-stream",
                ...(length === undefined ? {} : { "content-length": length }),
                "x-chad-sha256": digest,
              },
            }),
          )
        }),
      )
      yield* Effect.gen(function* () {
        const read = yield* Content.make({
          url: "https://cloud.invalid",
          machineId: "desktop",
          token: Redacted.make("machine-secret"),
        })
        expect(yield* read(get, expected)).toEqual(content)
        for (const invalid of [
          "short",
          "long",
          "corrupt",
          "header-length",
          "header-digest",
        ] as const) {
          body = content
          length = "5"
          digest = expected.sha256
          switch (invalid) {
            case "short":
              body = content.subarray(0, 4)
              break
            case "long":
              body = new Uint8Array([...content, 9])
              break
            case "corrupt":
              body = new Uint8Array([1, 255, 128, 3, 17])
              break
            case "header-length":
              length = "4"
              break
            case "header-digest":
              digest = "0".repeat(64)
              break
          }
          const result = yield* Effect.result(read(get, expected))
          expect(Result.isFailure(result) && result.failure.reason).toBe(
            "InvalidResponse",
          )
        }
        // workerd can stream the body with chunked transfer instead of Content-Length.
        body = content
        length = undefined
        digest = expected.sha256
        expect(yield* read(get, expected)).toEqual(content)
        body = new Uint8Array()
        expected = ref(body)
        length = "0"
        digest = expected.sha256
        expect(yield* read(get, expected)).toEqual(body)
        const before = calls
        const wrong = yield* Effect.result(
          read(
            {
              ...get,
              execution: {
                ...execution,
                machine: { ...execution.machine, machineId: "another" },
              },
            },
            expected,
          ),
        )
        expect(Result.isFailure(wrong) && wrong.failure.reason).toBe(
          "WrongExecution",
        )
        expect(calls).toBe(before)
        status = 403
        body = new TextEncoder().encode("private provider URL")
        const rejected = yield* Effect.result(read(get, expected))
        expect(Result.isFailure(rejected) && rejected.failure.reason).toBe(
          "Rejected",
        )
        expect(JSON.stringify(rejected)).not.toContain("private provider URL")
        expect(
          Schema.is(Chat.MediaRef)({
            sha256: digest,
            bytes: Chat.maxMediaBytes + 1,
          }),
        ).toBe(false)
      }).pipe(Effect.provideService(HttpClient.HttpClient, http))
    }),
  )
})
