import { createServer } from "node:http"
import { gunzipSync } from "node:zlib"
import { getGlobalScope, Scope } from "@sentry/node"
import { Cause, Effect } from "effect"
import { expect, test, vi } from "vitest"
import * as NodeReporter from "../../dist/observability/NodeReporter.js"
import * as Reporter from "../../dist/observability/Reporter.js"

const poison =
  "synthetic-secret-prompt-header-tool-session-machine-plugin@example.invalid"

test("official Node transport keeps wire data private and releases stalled or dripping sockets on close and deadline", async () => {
  const requests: string[] = []
  let mode: "complete" | "stall" | "drip" = "complete"
  let received = () => {}
  let disconnected = () => {}
  const server = createServer(async (request, response) => {
    request.socket.once("close", disconnected)
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const bytes = Buffer.concat(chunks)
    requests.push(
      (request.headers["content-encoding"] === "gzip"
        ? gunzipSync(bytes)
        : bytes
      ).toString(),
    )
    if (mode === "complete") response.writeHead(200).end("{}")
    if (mode === "drip") {
      response.writeHead(200)
      response.write(" ")
      const interval = setInterval(() => response.write(" "), 100)
      request.socket.once("close", () => clearInterval(interval))
    }
    received()
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (address === null || typeof address === "string")
    throw new Error("no listener")
  const global = new Scope()
  const scopeData = vi
    .spyOn(getGlobalScope(), "getScopeData")
    .mockImplementation(() => global.getScopeData())
  global.setUser({ id: poison, email: poison })
  global.setExtra("prompt", poison)
  global.addBreadcrumb({ message: poison })
  global.addAttachment({ filename: poison, data: poison })
  global.addEventProcessor((event, hint) => {
    hint.attachments = [{ filename: poison, data: poison }]
    return {
      ...event,
      message: poison,
      request: { url: poison, headers: { authorization: poison } },
      contexts: { runtime: { name: poison } },
      server_name: poison,
      release: poison,
      exception: {
        values: [
          {
            type: poison,
            value: poison,
            stacktrace: { frames: [{ filename: poison }] },
          },
        ],
      },
    }
  })
  const before = process.listeners("uncaughtException")
  const reporter = NodeReporter.make(
    "http://public@127.0.0.1:" + address.port + "/1",
  )
  try {
    const incident = reporter.capture("turn", "internal")
    expect(incident).toMatch(/^[a-f0-9]{32}$/)
    await reporter.close()
    expect(process.listeners("uncaughtException")).toEqual(before)
    expect(requests).toHaveLength(1)
    const wire = requests[0]!
    expect(wire).not.toContain(poison)
    const [header, item, payload, ...tail] = wire
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(header).toEqual({ event_id: incident })
    expect(item).toEqual({ type: "event" })
    expect(tail).toEqual([])
    expect(payload).toEqual({
      event_id: incident,
      platform: "node",
      level: "error",
      message: "Chad internal incident",
      exception: {
        values: [
          { type: "ChadInternalIncident", value: "Chad internal incident" },
        ],
      },
      tags: { component: "native-daemon", boundary: "turn", code: "internal" },
      fingerprint: ["chad-native", "turn", "internal"],
    })
    for (const scenario of [
      { mode: "stall", close: true },
      { mode: "drip", close: true },
      { mode: "stall", close: false },
      { mode: "drip", close: false },
    ] as const) {
      mode = scenario.mode
      const arrived = new Promise<void>((resolve) => {
        received = resolve
      })
      const released = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Incident socket remained open")),
          1800,
        )
        disconnected = () => {
          clearTimeout(timer)
          resolve()
        }
      })
      const bounded = NodeReporter.make(
        "http://public@127.0.0.1:" + address.port + "/1",
      )
      try {
        bounded.capture("turn", "internal")
        await arrived
        const start = performance.now()
        if (scenario.close) {
          await bounded.close()
          expect(performance.now() - start).toBeLessThan(1000)
        }
        await released
        expect(performance.now() - start).toBeLessThan(
          scenario.close ? 1000 : 1500,
        )
      } finally {
        await bounded.close()
      }
    }
    // An asynchronous ambient processor must not create a request after close.
    let resume = () => {}
    global.addEventProcessor(
      (event) =>
        new Promise((resolve) => {
          resume = () => resolve(event)
        }),
    )
    const late = NodeReporter.make(
      "http://public@127.0.0.1:" + address.port + "/1",
    )
    late.capture("turn", "internal")
    await late.close()
    const count = requests.length
    resume()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(requests).toHaveLength(count)
  } finally {
    scopeData.mockRestore()
    await reporter.close()
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    )
  }
})

test("disabled and malformed configuration are silent; broken and stalled exporters are bounded", async () => {
  const transport = vi.fn(() => ({
    send: vi.fn(() => Promise.resolve({})),
    flush: vi.fn(() => Promise.resolve(true)),
  }))
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {})
  try {
    for (const dsn of [
      undefined,
      "",
      poison,
      "http://secret:password@example.invalid/1",
    ]) {
      const disabled = NodeReporter.make(dsn, transport)
      expect(disabled.capture("daemon", "defect")).toBeUndefined()
      await disabled.close()
    }
    expect(transport).not.toHaveBeenCalled()
    expect(stderr).not.toHaveBeenCalled()
    const broken = NodeReporter.make("http://public@127.0.0.1/1", () => {
      throw new Error(poison)
    })
    expect(() => broken.capture("daemon", "defect")).not.toThrow()
    await broken.close()
    const sent = vi.fn(() => new Promise<never>(() => {}))
    const stalled = NodeReporter.make("http://public@127.0.0.1/1", () => ({
      send: sent,
      flush: () => new Promise<never>(() => {}),
    }))
    for (let i = 0; i < 30; i++) stalled.capture("daemon", "defect")
    const start = performance.now()
    await stalled.close()
    expect(performance.now() - start).toBeLessThan(1000)
    expect(sent.mock.calls.length).toBeLessThanOrEqual(8)
    expect(stalled.capture("daemon", "defect")).toBeUndefined()
  } finally {
    stderr.mockRestore()
  }
})

test("terminal classification excludes expected failures and telemetry defects cannot change recovery", async () => {
  const capture = vi.fn(() => {
    throw new Error(poison)
  })
  const reporter = { capture, close: async () => {} }
  await Effect.runPromise(
    Effect.all([
      Reporter.reportCause("daemon", Cause.interrupt()),
      Reporter.reportCause("daemon", Cause.fail({ _tag: "ValidationError" })),
      Reporter.reportCause(
        "daemon",
        Cause.die({ _tag: "CodexAuthError", reason: "RefreshFailed" }),
      ),
    ]).pipe(Effect.provideService(Reporter.Current, reporter)),
  )
  expect(capture).not.toHaveBeenCalled()
  await Effect.runPromise(
    Reporter.reportCause("daemon", Cause.die(new Error(poison))).pipe(
      Effect.provideService(Reporter.Current, reporter),
    ),
  )
  expect(capture).toHaveBeenCalledExactlyOnceWith("daemon", "defect")
})
