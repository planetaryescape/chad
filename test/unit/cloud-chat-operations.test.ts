import { it } from "@effect/vitest"
import { Deferred, Effect, Fiber, Redacted, Schema } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { expect } from "vitest"
import * as Chat from "../../src/cloud-connectors/ChatOperation.ts"
import * as Operations from "../../src/executor/ChatOperations.ts"

const input: Chat.Request = {
  version: 1,
  id: "one-intent",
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
    threadId: "channel",
    actorId: "owner",
  },
  operation: { _tag: "post", markdown: "ordinary reply" },
}
const pending: Chat.Record = {
  request: input,
  phase: "Pending",
  revision: 1,
  reservationId: null,
  result: null,
}
const succeeded: Chat.Record = {
  ...pending,
  phase: "Succeeded",
  revision: 3,
  reservationId: "reserved",
  result: {
    _tag: "post",
    id: "posted",
    thread: { platform: "discord", id: "channel" },
    timestamp: 1234,
  },
}
const make = Operations.make({
  url: "https://cloud.invalid",
  machineId: "desktop",
  token: Redacted.make("machine-fixture"),
})

it.effect(
  "lost enqueue acknowledgements reuse the immutable intent and polling returns the connector result",
  () =>
    Effect.gen(function* () {
      const accepted = yield* Deferred.make<void>()
      const polling = yield* Deferred.make<void>()
      const submitted: Array<Chat.Request> = []
      let saved = pending
      const http = HttpClient.make((request, url) =>
        Effect.gen(function* () {
          expect(request.headers.authorization).toBe("Bearer machine-fixture")
          expect(request.headers["x-chad-machine-id"]).toBe("desktop")
          expect(request.headers["x-chad-client-id"]).toBeUndefined()
          if (request.body._tag !== "Uint8Array")
            throw new Error("Expected JSON")
          const raw: unknown = JSON.parse(
            new TextDecoder().decode(request.body.body),
          )
          if (url.pathname.endsWith("/enqueue")) {
            submitted.push(yield* Schema.decodeUnknownEffect(Chat.Request)(raw))
            if (submitted.length === 1) {
              yield* Deferred.succeed(accepted, undefined)
              return HttpClientResponse.fromWeb(
                request,
                Response.json({}, { status: 503 }),
              )
            }
          } else {
            expect(yield* Schema.decodeUnknownEffect(Chat.Get)(raw)).toEqual({
              workspaceId: "workspace",
              id: input.id,
              execution: input.execution,
            })
            yield* Deferred.succeed(polling, undefined)
          }
          return HttpClientResponse.fromWeb(request, Response.json(saved))
        }).pipe(Effect.orDie),
      )
      yield* Effect.gen(function* () {
        const run = yield* make
        const fiber = yield* Effect.forkChild(run(input))
        yield* Deferred.await(accepted)
        yield* TestClock.adjust("100 millis")
        yield* Deferred.await(polling)
        saved = succeeded
        yield* TestClock.adjust("250 millis")
        expect(yield* Fiber.join(fiber)).toEqual(succeeded.result)
        expect(submitted).toEqual([input, input])
        expect(yield* run(input)).toEqual(succeeded.result)
        expect(submitted).toEqual([input, input, input])
      }).pipe(Effect.provideService(HttpClient.HttpClient, http))
    }),
)

it.effect(
  "authorization and contradictory or swapped responses fail closed without retrying",
  () =>
    Effect.gen(function* () {
      for (const mode of [
        "forbidden",
        "swapped",
        "wrong-thread",
        "contradictory",
      ] as const) {
        let calls = 0
        const http = HttpClient.make((request) => {
          calls++
          let response: unknown = { ...succeeded, phase: "Pending" }
          if (mode === "swapped")
            response = {
              ...succeeded,
              request: { ...input, id: "another-intent" },
            }
          if (mode === "wrong-thread")
            response = {
              ...succeeded,
              result: {
                _tag: "post",
                id: "posted",
                thread: { platform: "discord", id: "private-channel" },
                timestamp: 1234,
              },
            }
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json(response, {
                status: mode === "forbidden" ? 403 : 200,
              }),
            ),
          )
        })
        const result = yield* Effect.gen(function* () {
          const run = yield* make
          return yield* run(input).pipe(Effect.result)
        }).pipe(Effect.provideService(HttpClient.HttpClient, http))
        expect(result._tag).toBe("Failure")
        if (result._tag === "Failure")
          expect(result.failure.reason).toBe(
            mode === "forbidden" ? "Rejected" : "InvalidResponse",
          )
        expect(calls).toBe(1)
      }
    }),
)

it.effect(
  "an unresolved wait preserves its identity and can reconcile an uncertain outcome without a new send",
  () =>
    Effect.gen(function* () {
      const waiting = yield* Deferred.make<void>()
      const submissions: Array<Chat.Request> = []
      let saved = pending
      const http = HttpClient.make((request, url) =>
        Effect.gen(function* () {
          if (url.pathname.endsWith("/enqueue")) {
            if (request.body._tag !== "Uint8Array")
              throw new Error("Expected JSON")
            submissions.push(
              yield* Schema.decodeUnknownEffect(Chat.Request)(
                JSON.parse(new TextDecoder().decode(request.body.body)),
              ),
            )
          } else yield* Deferred.succeed(waiting, undefined)
          return HttpClientResponse.fromWeb(request, Response.json(saved))
        }).pipe(Effect.orDie),
      )
      yield* Effect.gen(function* () {
        const run = yield* make
        const fiber = yield* Effect.forkChild(run(input).pipe(Effect.result))
        yield* Deferred.await(waiting)
        yield* TestClock.adjust("1 minute")
        const timedOut = yield* Fiber.join(fiber)
        expect(timedOut._tag).toBe("Failure")
        if (timedOut._tag === "Failure")
          expect(timedOut.failure.reason).toBe("Unresolved")
        saved = { ...succeeded, phase: "Unknown", result: { _tag: "Unknown" } }
        expect(yield* run(input)).toEqual({ _tag: "Unknown" })
        expect(submissions).toEqual([input, input])
      }).pipe(Effect.provideService(HttpClient.HttpClient, http))
    }),
)
