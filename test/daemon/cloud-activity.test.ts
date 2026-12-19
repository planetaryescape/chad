import { createServer } from "node:http"
import { Effect, Layer, Redacted, Result } from "effect"
import { FetchHttpClient } from "effect/http"
import { expect, onTestFinished, test } from "vitest"
import * as Activity from "../../src/Activity.ts"
import * as Remote from "../../src/executor/Activity.ts"

test("remote activity preserves the complete native page and cursor contract over machine-authenticated HTTP and reports typed failures", async () => {
  const requests: Array<URL> = []
  let mode: "page" | "invalid" | "unavailable" | "bad-input" | "forbidden" =
    "page"
  const cursor: Activity.Cursor = { startedAt: 100, sequence: 2 }
  const first: Activity.Page = {
    turns: [
      {
        id: "logical-turn",
        sessionId: "session",
        origin: "message",
        model: null,
        outcome: "answered",
        startedAt: 100,
        endedAt: null,
      },
    ],
    next: cursor,
  }
  const second: Activity.Page = {
    turns: [
      {
        id: "plugin-turn",
        sessionId: "session",
        origin: "plugin",
        model: "fixture-model",
        outcome: "stopped",
        startedAt: 90,
        endedAt: 95,
      },
      {
        id: null,
        sessionId: null,
        origin: null,
        model: null,
        outcome: null,
        startedAt: 80,
        endedAt: null,
      },
    ],
    next: null,
  }
  const server = createServer((request, response) => {
    expect(request.method).toBe("GET")
    expect(request.headers.authorization).toBe("Bearer fixture-machine-token")
    expect(request.headers["x-chad-machine-id"]).toBe("fixture-machine")
    expect(request.headers["x-chad-protocol-version"]).toBe("1")
    const url = new URL(request.url ?? "", "http://127.0.0.1")
    requests.push(url)
    expect(url.pathname).toBe("/api/activity/machine")
    response.setHeader("content-type", "application/json")
    if (mode === "invalid") {
      response.end(
        JSON.stringify({
          turns: [{ private: "fixture-machine-token" }],
          next: null,
        }),
      )
    } else if (mode === "unavailable") {
      response
        .writeHead(503)
        .end(JSON.stringify({ error: { reason: "unavailable" } }))
    } else if (mode === "bad-input") {
      response
        .writeHead(400)
        .end(JSON.stringify({ error: { reason: "invalid_input" } }))
    } else if (mode === "forbidden") {
      response
        .writeHead(403)
        .end(JSON.stringify({ error: { reason: "forbidden" } }))
    } else {
      response.end(
        JSON.stringify(url.searchParams.has("before") ? second : first),
      )
    }
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  )
  const address = server.address()
  if (address === null || typeof address === "string")
    throw new Error("missing fixture address")
  const live = Remote.layer({
    url: `http://127.0.0.1:${address.port}`,
    machineId: "fixture-machine",
    token: Redacted.make("fixture-machine-token"),
  }).pipe(Layer.provide(FetchHttpClient.layer))
  await Effect.runPromise(
    Effect.gen(function* () {
      const activity = yield* Activity.Activity
      expect(yield* activity.recent({ limit: 2 })).toEqual(first)
      expect(yield* activity.recent({ limit: 2, before: cursor })).toEqual(
        second,
      )
      expect(requests[0]?.searchParams.get("limit")).toBe("2")
      expect(requests[0]?.searchParams.has("before")).toBe(false)
      expect(requests[1]?.searchParams.get("before")).toBe(
        JSON.stringify(cursor),
      )
      expect(Array.from(requests[1]?.searchParams.keys() ?? [])).toEqual([
        "limit",
        "before",
      ])

      const invalidInput = yield* activity
        .recent({ limit: 101 })
        .pipe(Effect.result)
      expect(
        Result.isFailure(invalidInput) && invalidInput.failure.reason,
      ).toBe("invalid_input")
      expect(requests).toHaveLength(2)

      for (const [nextMode, expected] of [
        { mode: "invalid", reason: "invalid_metadata" },
        { mode: "unavailable", reason: "unavailable" },
        { mode: "bad-input", reason: "invalid_input" },
        { mode: "forbidden", reason: "unavailable" },
      ].map((failure) => [failure.mode, failure.reason])) {
        if (
          nextMode === "invalid" ||
          nextMode === "unavailable" ||
          nextMode === "bad-input" ||
          nextMode === "forbidden"
        )
          mode = nextMode
        const result = yield* activity.recent({ limit: 2 }).pipe(Effect.result)
        expect(Result.isFailure(result) && result.failure.reason).toBe(expected)
        expect(JSON.stringify(result)).not.toContain("fixture-machine-token")
      }
    }).pipe(Effect.provide(live)),
  )
})
