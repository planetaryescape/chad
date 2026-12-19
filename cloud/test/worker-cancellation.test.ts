import { env } from "cloudflare:workers"
import { SELF } from "cloudflare:test"
import { expect, it } from "vitest"
import worker from "../src/worker.ts"

it("releases an authenticated request body when the client aborts", async () => {
  const reading = Promise.withResolvers<void>()
  let cancelled = false
  const body = new ReadableStream<Uint8Array>(
    {
      pull() {
        reading.resolve()
      },
      cancel() {
        cancelled = true
      },
    },
    { highWaterMark: 0 },
  )
  const controller = new AbortController()
  const request = new Request("https://chad.example/api/notes/capture", {
    method: "POST",
    headers: {
      authorization: `Bearer ${"owner-cancellation-fixture-".repeat(2)}`,
      "content-type": "application/json",
    },
    body,
    signal: controller.signal,
  })
  const settled = worker
    .fetch(request, {
      DB: env.DB,
      OWNER_API_TOKEN: "owner-cancellation-fixture-".repeat(2),
      DASHBOARD_ORIGIN: "https://chad.example",
      CLUSTER_POOL: SELF,
      CLUSTER_GATEWAY_TOKEN: "entities-proof",
    })
    .then(
      () => undefined,
      () => undefined,
    )
  await reading.promise
  controller.abort()
  await settled
  expect(cancelled).toBe(true)
  expect(request.body?.locked).toBe(false)
})
