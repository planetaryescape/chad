import { Clock, Effect, Schema } from "effect"
import { boundedText, InputError } from "../http/Input.ts"
import { errorResponse } from "../http/Routes.ts"
import { Authentication, AuthenticationError } from "./Authentication.ts"
import {
  ClientCredentialStore,
  WorkspaceConnectInput,
} from "./ClientCredentials.ts"
import { credentialsFromRequest, sameOriginMutation } from "./Http.ts"

const Fields = {
  ...WorkspaceConnectInput.fields,
  approvalExpiresAt: Schema.NumberFromString.check(
    Schema.isInt(),
    Schema.isGreaterThanOrEqualTo(0),
  ),
}
const Query = Schema.Struct(Fields)
const Decision = Schema.Struct({
  ...Fields,
  decision: Schema.Literals(["approve", "deny"]),
})
const escape = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
const page = (body: string, status = 200) =>
  new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect Chad</title><style>body{font:18px system-ui;max-width:36rem;margin:3rem auto;padding:1.5rem;line-height:1.5;color:#18202b;background:#fafaf8}button,a{font:inherit;padding:.8rem 1rem}button{cursor:pointer}code{font-size:1.5rem;letter-spacing:.1em}small{overflow-wrap:anywhere}</style><main>${body}</main></html>`,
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

export const makeWorkspaceConnectHandler = Effect.fn(
  "WorkspaceConnectHttp.makeHandler",
)(function* (allowedOrigins: ReadonlyArray<string>) {
  const auth = yield* Authentication
  const store = yield* ClientCredentialStore
  return Effect.fn("WorkspaceConnectHttp.handle")(
    function* (request: Request) {
      const url = new URL(request.url)
      if (url.pathname !== "/workspace/connect") return undefined
      yield* auth.dashboard(yield* credentialsFromRequest(request))
      if (request.method !== "GET" && request.method !== "POST")
        return page("<h1>Method not allowed</h1>", 405)
      if (!sameOriginMutation(request, allowedOrigins))
        return yield* new AuthenticationError({ reason: "forbidden" })
      if (
        request.method === "POST" &&
        request.headers.get("content-type")?.split(";")[0]?.trim() !==
          "application/x-www-form-urlencoded"
      )
        return yield* new InputError({ reason: "unsupported_media_type" })
      const source =
        request.method === "GET"
          ? url.searchParams
          : new URLSearchParams(yield* boundedText(request, 4096))
      const pairs = Array.from(source.entries())
      if (
        pairs.length > 5 ||
        new Set(pairs.map(([key]) => key)).size !== pairs.length
      )
        return yield* new InputError({ reason: "invalid_input" })
      const input = yield* Schema.decodeUnknownEffect(
        request.method === "GET" ? Query : Decision,
        { onExcessProperty: "error" },
      )(Object.fromEntries(pairs)).pipe(
        Effect.mapError(() => new InputError({ reason: "invalid_input" })),
      )
      const now = yield* Clock.currentTimeMillis
      if (
        input.approvalExpiresAt <= now ||
        input.approvalExpiresAt > now + 600_000
      )
        return page(
          "<h1>Connection request expired</h1><p>Return to Chad and try connecting again. Your phone's reminders and notes are unchanged.</p>",
          410,
        )
      const callback = `chad://workspace-connected?client=${input.clientId}`
      if ("decision" in input) {
        if (input.decision === "deny")
          return page(
            "<h1>Phone not connected</h1><p>No access was granted. Close this browser to return to Chad.</p>",
          )
        yield* store.connectWorkspace({
          clientId: input.clientId,
          name: input.name,
          credentialHash: input.credentialHash,
          approvalExpiresAt: input.approvalExpiresAt,
        })
        return page(
          `<h1>Phone approved</h1><p>This phone can sync your reminders, notes and workspace organization. You can revoke its Workspace credential at any time.</p><p><a href="${callback}">Return to Chad</a></p>`,
        )
      }
      const code = input.credentialHash.slice(0, 8).toUpperCase()
      const fields = Object.entries(input)
        .map(
          ([key, value]) =>
            `<input type="hidden" name="${key}" value="${escape(String(value))}">`,
        )
        .join("")
      return page(
        `<h1>Connect this phone</h1><p>Approve <strong>${escape(input.name)}</strong> only if you started this request in Chad and the app shows this code:</p><p><code>${code}</code></p><p><small>${input.clientId}</small></p><p>This grants read and write access to reminders, notes and workspace organization. It does not grant worker execution, administration or recording access.</p><p>Cloudflare keeps the shared records. Existing phone data stays on your phone until sync reconciles it; conflicting edits are kept as recovery copies.</p><form method="post" action="/workspace/connect">${fields}<button name="decision" value="approve">Approve This Phone</button> <button name="decision" value="deny">Deny</button></form>`,
      )
    },
    Effect.catch((error) => Effect.succeed(errorResponse(error))),
  )
})
