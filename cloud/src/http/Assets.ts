import { Effect, Schema } from "effect"
import { Authentication } from "../auth/Authentication.ts"
import { credentialsFromRequest } from "../auth/Http.ts"

class AssetError extends Schema.TaggedError<AssetError>()("AssetError", {}) {}

interface AssetBinding {
  readonly fetch: (request: Request) => Promise<Response>
}

const AssetPath = Schema.String.check(
  Schema.isPattern(
    /^\/(?:index\.html|assets\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,200}\.(?:js|css|woff2))?$/,
  ),
)
const PagePath = Schema.String.check(
  Schema.isPattern(
    /^\/(?:notes|catalog|activity|host|sentry|memory|workers|pull-requests(?:\/[a-zA-Z0-9_-]+\/(?!\.{1,2}\/)[a-zA-Z0-9_.-]+\/[1-9][0-9]{0,9})?)$/,
  ),
)

export const serveAssets = Effect.fn("DashboardAssets.serve")(function* (
  request: Request,
  assets: AssetBinding | undefined,
) {
  const url = new URL(request.url)
  const page = Schema.is(PagePath)(url.pathname)
  if (assets === undefined || (!Schema.is(AssetPath)(url.pathname) && !page)) {
    return undefined
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, {
      status: 405,
      headers: { allow: "GET, HEAD", "cache-control": "no-store" },
    })
  }
  const authenticated = yield* Authentication
  const credentials = yield* credentialsFromRequest(request)
  yield* authenticated.dashboard(credentials)
  if (url.pathname === "/" || page) url.pathname = "/index.html"
  return yield* Effect.tryPromise({
    try: () =>
      assets.fetch(
        new Request(url, {
          method: request.method,
          redirect: "manual",
        }),
      ),
    catch: () => new AssetError({}),
  }).pipe(
    Effect.map((response) => {
      const headers = new Headers(response.headers)
      headers.set("cache-control", "private, no-store")
      headers.set("x-content-type-options", "nosniff")
      headers.set("referrer-policy", "no-referrer")
      headers.set(
        "content-security-policy",
        "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      )
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      })
    }),
    Effect.catch(() =>
      Effect.succeed(
        Response.json(
          { error: { reason: "unavailable" } },
          { status: 503, headers: { "cache-control": "no-store" } },
        ),
      ),
    ),
  )
})
