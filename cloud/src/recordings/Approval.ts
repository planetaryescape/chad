import { Effect, Redacted, Schema } from "effect"
import { HttpClientRequest, HttpClientResponse } from "effect/http"
import { Authentication, AuthenticationError } from "../auth/Authentication.ts"
import { credentialsFromRequest, sameOriginMutation } from "../auth/Http.ts"
import { RecordingError, RecordingId } from "./Model.ts"

const Detail = Schema.Struct({
  id: RecordingId,
  deviceName: Schema.String,
  state: Schema.Literals(["pending", "approved", "revoked", "expired"]),
  expiresAt: Schema.Number,
})

export class RecordingApprovalError extends Schema.TaggedError<RecordingApprovalError>()(
  "RecordingApprovalError",
  {
    reason: Schema.Literals(["transport", "http", "decoding"]),
    status: Schema.optionalKey(Schema.Int),
  },
) {}

const escape = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")

const readForm = async (request: Request) => {
  const reader = request.body?.getReader()
  if (reader === undefined) return ""
  let size = 0
  const chunks: Array<Uint8Array> = []
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.byteLength
      if (size > 2048) throw new Error("Approval form too large")
      chunks.push(part.value)
    }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return new TextDecoder().decode(bytes)
  } finally {
    await Promise.allSettled([reader.cancel()])
    reader.releaseLock()
  }
}

const page = (body: string, status = 200) =>
  new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Chad recording backup</title><style>body{font:18px system-ui;max-width:36rem;margin:4rem auto;padding:1.5rem;line-height:1.5}button,a{font:inherit;padding:.8rem 1.2rem}code{font-size:1.5rem}</style><main>${body}</main></html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "private, no-store",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
        "referrer-policy": "same-origin",
        "x-content-type-options": "nosniff",
      },
    },
  )

export const makeApprovalHandler = Effect.fn("RecordingApproval.makeHandler")(
  function* (options: {
    readonly service: Pick<Fetcher, "fetch"> | undefined
    readonly ownerToken: Redacted.Redacted<string>
    readonly allowedOrigins: ReadonlyArray<string>
  }) {
    const auth = yield* Authentication
    const proxy = Effect.fn("RecordingApproval.proxy")(function* (
      id: string,
      method: "GET" | "POST",
    ) {
      const service = options.service
      if (service === undefined)
        return yield* new RecordingError({ reason: "unavailable" })
      const target = `https://recordings.internal/admin/pair/${id}${method === "POST" ? "/approve" : ""}`
      const response = yield* Effect.tryPromise({
        try: () =>
          service.fetch(target, {
            method,
            headers: {
              authorization: `Bearer ${Redacted.value(options.ownerToken)}`,
            },
            redirect: "manual",
          }),
        catch: () => new RecordingApprovalError({ reason: "transport" }),
      })
      return yield* HttpClientResponse.matchStatus(
        HttpClientResponse.fromWeb(
          HttpClientRequest.make(method)(target),
          response,
        ),
        {
          "2xx": (value) =>
            HttpClientResponse.schemaBodyJson(Schema.Unknown)(value).pipe(
              Effect.mapError(
                () => new RecordingApprovalError({ reason: "decoding" }),
              ),
            ),
          404: () => Effect.fail(new RecordingError({ reason: "not_found" })),
          orElse: (value) =>
            Effect.fail(
              new RecordingApprovalError({
                reason: "http",
                status: value.status,
              }),
            ),
        },
      )
    })
    return Effect.fn("RecordingApproval.handle")(function* (request: Request) {
      const url = new URL(request.url)
      if (url.pathname !== "/recordings/connect") return undefined
      yield* auth.dashboard(yield* credentialsFromRequest(request))
      if (!sameOriginMutation(request, options.allowedOrigins))
        return yield* new AuthenticationError({ reason: "forbidden" })
      if (request.method !== "GET" && request.method !== "POST")
        return page("<h1>Method not allowed</h1>", 405)
      const length = request.headers.get("content-length")
      if (
        request.method === "POST" &&
        (length === null || Number(length) > 2048)
      )
        return page("<h1>Invalid approval</h1>", 400)
      const source =
        request.method === "GET"
          ? url.searchParams
          : new URLSearchParams(
              yield* Effect.tryPromise({
                try: () => readForm(request),
                catch: () => new RecordingError({ reason: "invalid" }),
              }),
            )
      const id = yield* Schema.decodeUnknownEffect(RecordingId)(
        source.get("pair"),
      ).pipe(Effect.mapError(() => new RecordingError({ reason: "invalid" })))
      if (request.method === "POST") {
        yield* Schema.decodeUnknownEffect(
          Schema.Struct({ approved: Schema.Literal(true) }),
        )(yield* proxy(id, "POST")).pipe(
          Effect.mapError(
            () => new RecordingApprovalError({ reason: "decoding" }),
          ),
        )
        return page(
          `<h1>Phone approved</h1><p>This phone can back up and play your recordings, but has no access to your reminders, notes or agent controls.</p><p><a href="chad-recordings://connected?pair=${id}">Return to Chad</a></p>`,
        )
      }
      const detail = yield* Schema.decodeUnknownEffect(Detail)(
        yield* proxy(id, "GET"),
      ).pipe(
        Effect.mapError(
          () => new RecordingApprovalError({ reason: "decoding" }),
        ),
      )
      if (detail.state !== "pending")
        return page(
          "<h1>This connection request is no longer pending</h1><p>Return to Chad and start a new connection.</p>",
          409,
        )
      const code = detail.id.replaceAll("-", "").slice(0, 8).toUpperCase()
      return page(
        `<h1>Connect recording backup</h1><p>Approve <strong>${escape(detail.deviceName)}</strong> only if you started this request in Chad and the app shows this code:</p><p><code>${code}</code></p><p>This grants access to private recording backup and playback only. It does not grant access to reminders, notes or agent execution.</p><form method="post" action="/recordings/connect"><input type="hidden" name="pair" value="${id}"><button type="submit">Approve This Phone</button></form>`,
      )
    })
  },
)
