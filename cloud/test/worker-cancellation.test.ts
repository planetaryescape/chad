import { getGlobalScope } from "@sentry/cloudflare"
import { env } from "cloudflare:workers"
import {
  SELF,
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test"
import { expect, it, vi } from "vitest"
import worker from "../src/worker.ts"

it("releases an authenticated request body when the client aborts", async () => {
  const network = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("network must not be used"))
  const context = createExecutionContext()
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
    .fetch(
      request,
      {
        CHAD_SENTRY_DSN: "https://testkey@sentry.example/1",
        DB: env.DB,
        OWNER_API_TOKEN: "owner-cancellation-fixture-".repeat(2),
        DASHBOARD_ORIGIN: "https://chad.example",
        CLUSTER_POOL: SELF,
        CLUSTER_GATEWAY_TOKEN: "entities-proof",
      },
      context,
    )
    .then(
      () => undefined,
      () => undefined,
    )
  await reading.promise
  controller.abort()
  await settled
  await waitOnExecutionContext(context)
  expect(network).not.toHaveBeenCalled()
  network.mockRestore()
  expect(cancelled).toBe(true)
  expect(request.body?.locked).toBe(false)
})

it("exports only a fresh allowlisted defect envelope and leaves responses intact", async () => {
  const poison = "private-prompt-token-session-machine-user-query-stack"
  const envelopes: string[] = []
  const network = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (_url, init) => {
      envelopes.push(await new Response(init?.body).text())
      return new Response(null, { status: 200 })
    })
  const logging = vi.spyOn(console, "error").mockImplementation(() => {})
  const sdkScope = getGlobalScope()
  sdkScope.setUser({ id: poison, ip_address: poison })
  sdkScope.setTag("private", poison)
  sdkScope.setExtra("prompt", poison)
  sdkScope.setContext("request", {
    url: poison,
    headers: { private: poison },
    body: poison,
  })
  sdkScope.addBreadcrumb({ message: poison, data: { tool: poison } })
  sdkScope.addAttachment({ filename: poison, data: poison })
  const base = {
    DB: env.DB,
    OWNER_API_TOKEN: "owner-cancellation-fixture-".repeat(2),
    DASHBOARD_ORIGIN: "https://chad.example",
    CLUSTER_POOL: SELF,
    CLUSTER_GATEWAY_TOKEN: "entities-proof",
    CHAD_SENTRY_DSN: "https://testkey@sentry.example/1",
  }
  const request = () =>
    new Request(`https://chad.example/api/notes/capture?input=${poison}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${base.OWNER_API_TOKEN}`,
        "x-private": poison,
        "content-type": "application/json",
      },
      body: JSON.stringify({ prompt: poison }),
    })
  const defectEnv = (dsn = base.CHAD_SENTRY_DSN) => ({
    ...base,
    CHAD_SENTRY_DSN: dsn,
    get OWNER_API_TOKEN(): string {
      throw new Error(poison)
    },
  })
  const run = async (bindings: typeof base) => {
    const context = createExecutionContext()
    const response = await worker.fetch(request(), bindings, context)
    await waitOnExecutionContext(context)
    return response
  }
  try {
    const response = await run(defectEnv())
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: { reason: "unavailable" } })
    expect(envelopes).toHaveLength(1)
    const first = envelopes[0]!
    expect(first).not.toContain(poison)
    const [header, item, event] = first
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(item).toEqual({ type: "event" })
    expect(Object.keys(header)).toEqual(["event_id"])
    expect(event).toEqual({
      event_id: expect.stringMatching(/^[a-f0-9]{32}$/),
      level: "error",
      message: "Unexpected public Worker defect",
      tags: {
        boundary: "fetch",
        component: "public-worker",
        error_code: "unexpected_defect",
        incident_id: header.event_id,
      },
      fingerprint: ["public-worker", "fetch", "unexpected_defect"],
    })
    expect(event.event_id).toBe(header.event_id)
    expect(logging).toHaveBeenCalledExactlyOnceWith({
      event: "chad.public.defect",
      component: "public-worker",
      boundary: "fetch",
      error_code: "unexpected_defect",
      incident_id: header.event_id,
    })
    // Typed configuration/auth/validation failures must not become incidents.
    expect((await run({ ...base, OWNER_API_TOKEN: "short" })).status).toBe(503)
    const unauthorized = createExecutionContext()
    expect(
      (
        await worker.fetch(
          new Request("https://chad.example/api/notes"),
          base,
          unauthorized,
        )
      ).status,
    ).toBe(401)
    await waitOnExecutionContext(unauthorized)
    expect((await run(base)).status).toBe(400)
    expect(envelopes).toHaveLength(1)
    await run(defectEnv(""))
    await run(defectEnv(`malformed-${poison}`))
    expect(envelopes).toHaveLength(1)
    expect(logging).toHaveBeenCalledTimes(3)
    network.mockRejectedValue(new Error(poison))
    expect((await run(defectEnv())).status).toBe(503)
    expect(network).toHaveBeenCalledTimes(2)
    expect(logging).toHaveBeenCalledTimes(4)
    // Even a stream of unexpected defects cannot create an unbounded export storm.
    for (let i = 0; i < 10; i++) {
      expect((await run(defectEnv())).status).toBe(503)
    }
    expect(network).toHaveBeenCalledTimes(8)
    expect(JSON.stringify(logging.mock.calls)).not.toContain(poison)
  } finally {
    network.mockRestore()
    logging.mockRestore()
    sdkScope.setUser(null)
    sdkScope.setTag("private", undefined)
    sdkScope.setExtra("prompt", undefined)
    sdkScope.setContext("request", null)
    sdkScope.clearBreadcrumbs()
    sdkScope.clearAttachments()
  }
})
