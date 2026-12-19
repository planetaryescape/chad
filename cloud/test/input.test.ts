import { Deferred, Effect, Fiber, Schema } from "effect"
import { expect, it } from "vitest"
import { jsonInput } from "../src/http/Input.ts"

const Input = Schema.Struct({ title: Schema.String })

it("decodes bounded JSON and rejects unknown fields and unsupported media", async () => {
  const request = (body: string, contentType = "application/json") =>
    new Request("https://chad.example/api/notes/capture", {
      method: "POST",
      headers: { "content-type": contentType },
      body,
    })
  expect(
    await Effect.runPromise(jsonInput(request('{"title":"fixture"}'), Input)),
  ).toEqual({ title: "fixture" })
  expect(
    (
      await Effect.runPromise(
        Effect.flip(
          jsonInput(
            request('{"title":"fixture","permission":"execute"}'),
            Input,
          ),
        ),
      )
    ).reason,
  ).toBe("invalid_input")
  expect(
    (
      await Effect.runPromise(
        Effect.flip(jsonInput(request("{}", "text/plain"), Input)),
      )
    ).reason,
  ).toBe("unsupported_media_type")
})

it("counts streamed bytes instead of trusting content length", async () => {
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"title":"too large"}'))
    },
    cancel() {
      cancelled = true
    },
  })
  const request = new Request("https://chad.example/api/notes/capture", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  })
  const failure = await Effect.runPromise(
    Effect.flip(jsonInput(request, Input, 8)),
  )
  expect(failure.reason).toBe("body_too_large")
  expect(cancelled).toBe(true)
})

it("cancels and releases a stalled request body when its fiber is interrupted", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const reading = yield* Deferred.make<void>()
      let cancelled = false
      const body = new ReadableStream<Uint8Array>(
        {
          pull() {
            Effect.runSync(Deferred.succeed(reading, undefined))
          },
          cancel() {
            cancelled = true
          },
        },
        { highWaterMark: 0 },
      )
      const request = new Request("https://chad.example/api/notes/capture", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      })
      const fiber = yield* Effect.forkChild(jsonInput(request, Input))
      yield* Deferred.await(reading)
      yield* Fiber.interrupt(fiber)
      expect(cancelled).toBe(true)
      expect(request.body?.locked).toBe(false)
    }),
  )
})
