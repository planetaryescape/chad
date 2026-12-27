import { applyD1Migrations } from "cloudflare:test"
import { env } from "cloudflare:workers"
import { Effect, Layer, Redacted, Schema } from "effect"
import { beforeEach, expect, it } from "vitest"
import {
  Authentication,
  AuthenticationError,
} from "../src/auth/Authentication.ts"
import { makeApprovalHandler } from "../src/recordings/Approval.ts"
import { PairResponse } from "../src/recordings/Model.ts"
import recordingWorker from "../src/recordings/worker.ts"

const owner = "test-owner-token-not-a-real-credential"
const secret = "N".repeat(43)
const recordingEnv = {
  DB: env.RECORDINGS_DB,
  BUCKET: env.RECORDING_BUCKET,
  OWNER_API_TOKEN: owner,
}
const authentication = Layer.succeed(
  Authentication,
  Authentication.of({
    owner: () =>
      Effect.fail(new AuthenticationError({ reason: "unauthenticated" })),
    machine: () =>
      Effect.fail(new AuthenticationError({ reason: "unauthenticated" })),
    dashboard: (credentials) =>
      credentials.access !== undefined &&
      Redacted.value(credentials.access) === "test-owner-access"
        ? Effect.succeed({ _tag: "Dashboard" })
        : Effect.fail(new AuthenticationError({ reason: "unauthenticated" })),
  }),
)
const service = {
  fetch: (input: RequestInfo | URL, init?: RequestInit) =>
    recordingWorker.fetch(new Request(input, init), recordingEnv),
}
const run = (request: Request) =>
  Effect.runPromise(
    Effect.flatMap(
      makeApprovalHandler({
        service,
        ownerToken: Redacted.make(owner),
        allowedOrigins: ["https://chad.example"],
      }),
      (handler) => handler(request),
    ).pipe(
      Effect.provide(authentication),
      Effect.catchTag("AuthenticationError", (error) =>
        Effect.succeed(
          new Response(null, {
            status: error.reason === "unauthenticated" ? 401 : 403,
          }),
        ),
      ),
    ),
  )

beforeEach(async () => {
  await applyD1Migrations(env.RECORDINGS_DB, env.TEST_RECORDING_MIGRATIONS)
})

it("requires authenticated, same-origin, explicit approval and keeps credentials out of the browser", async () => {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(secret),
  )
  const tokenHash = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")
  const pairResponse = await recordingWorker.fetch(
    new Request("https://recordings.example/v1/pair", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tokenHash,
        deviceName: "<script>untrusted</script>",
      }),
    }),
    recordingEnv,
  )
  const pair = Schema.decodeUnknownSync(PairResponse)(await pairResponse.json())
  const url = `https://chad.example/recordings/connect?pair=${pair.id}`
  expect((await run(new Request(url)))?.status).toBe(401)
  const headers = { "cf-access-jwt-assertion": "test-owner-access" }
  const view = await run(new Request(url, { headers }))
  expect(view?.status).toBe(200)
  expect(view?.headers.get("cache-control")).toContain("no-store")
  expect(view?.headers.get("referrer-policy")).toBe("same-origin")
  expect(view?.headers.get("content-security-policy")).toContain(
    "frame-ancestors 'none'",
  )
  const html = await view?.text()
  expect(html).toContain("&lt;script&gt;")
  expect(html).not.toContain("<script>")
  expect(html).not.toContain(secret)
  expect(html).not.toContain(owner)
  const status = () =>
    recordingWorker.fetch(
      new Request(`https://recordings.example/v1/pair/${pair.id}/status`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${secret}`,
          "x-chad-recording-device": pair.id,
        },
      }),
      recordingEnv,
    )
  expect(await (await status()).json()).toEqual({ state: "pending" })
  const body = new URLSearchParams({ pair: pair.id }).toString()
  const approve = (origin: string) =>
    run(
      new Request("https://chad.example/recordings/connect", {
        method: "POST",
        headers: {
          ...headers,
          origin,
          "content-type": "application/x-www-form-urlencoded",
          "content-length": String(new TextEncoder().encode(body).byteLength),
        },
        body,
      }),
    )
  expect((await approve("https://attacker.example"))?.status).toBe(403)
  expect((await approve("null"))?.status).toBe(403)
  expect(await (await status()).json()).toEqual({ state: "pending" })
  const approved = await approve("https://chad.example")
  expect(approved?.status).toBe(200)
  const approvedHTML = await approved?.text()
  expect(approvedHTML).toContain(`chad-recordings://connected?pair=${pair.id}`)
  expect(approvedHTML).not.toContain(secret)
  expect(approvedHTML).not.toContain(owner)
  expect(await (await status()).json()).toEqual({ state: "approved" })
})

it("keeps approval transport, HTTP and decoding failures distinct", async () => {
  for (const reason of ["transport", "http", "decoding"]) {
    const failingService = {
      fetch: async () => {
        if (reason === "transport")
          throw new Error("Synthetic transport failure")
        if (reason === "http") return new Response(null, { status: 502 })
        return new Response("not-json", {
          headers: { "content-type": "application/json" },
        })
      },
    }
    const error = await Effect.runPromise(
      Effect.flatMap(
        makeApprovalHandler({
          service: failingService,
          ownerToken: Redacted.make(owner),
          allowedOrigins: ["https://chad.example"],
        }),
        (handler) =>
          handler(
            new Request(
              "https://chad.example/recordings/connect?pair=11111111-1111-4111-8111-111111111111",
              { headers: { "cf-access-jwt-assertion": "test-owner-access" } },
            ),
          ),
      ).pipe(Effect.provide(authentication), Effect.flip),
    )
    expect(error._tag).toBe("RecordingApprovalError")
    expect(error.reason).toBe(reason)
  }
})
