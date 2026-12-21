import { Effect, Match, Schema } from "effect"
import { Authentication, AuthenticationError } from "../auth/Authentication.ts"
import { credentialsFromRequest } from "../auth/Http.ts"
import { PullRequests } from "./GitHub.ts"
import * as M from "./Model.ts"
import { BypassGitHubCache } from "./ReadCache.ts"

const json = (body: unknown, status = 200) =>
  Response.json(body, {
    status,
    headers: {
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  })
const decode = <S extends Schema.Constraint>(schema: S, input: unknown) =>
  Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(input).pipe(
    Effect.mapError(() => new M.GitHubUnavailable({ reason: "invalid_input" })),
  )
const failureStatus = (reason: M.GitHubUnavailable["reason"]) =>
  Match.value(reason).pipe(
    Match.when("invalid_input", () => 400),
    Match.when("not_found", () => 404),
    Match.when("changed", () => 409),
    Match.when("too_large", () => 413),
    Match.when("rate_limited", () => 429),
    Match.whenOr("not_configured", "unauthorized", "forbidden", () => 503),
    Match.whenOr(
      "unavailable",
      "upstream_error",
      "invalid_response",
      () => 502,
    ),
    Match.exhaustive,
  )
export const makePullRequestHandler = Effect.gen(function* () {
  const auth = yield* Authentication
  const requests = yield* PullRequests
  return Effect.fn("PullRequests.http")(
    function* (request: Request) {
      const url = new URL(request.url)
      const detail = url.pathname === "/api/pull-requests/detail"
      if (!detail && url.pathname !== "/api/pull-requests") return undefined
      const principal = yield* auth.dashboard(
        yield* credentialsFromRequest(request),
      )
      if (principal._tag === "Machine") {
        return yield* new AuthenticationError({ reason: "forbidden" })
      }
      if (request.method !== "GET")
        return json({ error: { reason: "method_not_allowed" } }, 405)
      if (
        url.search.length > 8192 ||
        [...url.searchParams.keys()].length !==
          new Set(url.searchParams.keys()).size
      ) {
        return yield* new M.GitHubUnavailable({ reason: "invalid_input" })
      }
      const allowed = detail
        ? ["repository", "number", "page", "head", "base"]
        : ["scope", "after", "repository", "search"]
      if ([...url.searchParams.keys()].some((key) => !allowed.includes(key))) {
        return yield* new M.GitHubUnavailable({ reason: "invalid_input" })
      }
      if (detail) {
        const selection = yield* decode(M.Selection, {
          repository: url.searchParams.get("repository"),
          number: Number(url.searchParams.get("number")),
          page: Number(url.searchParams.get("page") ?? "1"),
          head: url.searchParams.get("head"),
          base: url.searchParams.get("base"),
        })
        return json(yield* requests.detail(selection))
      }
      const input = yield* decode(M.ListInput, {
        scope: url.searchParams.get("scope") ?? "all",
        after: url.searchParams.get("after"),
        repository: url.searchParams.get("repository"),
        search: url.searchParams.get("search") ?? "",
      })
      const bypass =
        request.headers
          .get("cache-control")
          ?.split(",")
          .some((directive) => directive.trim().toLowerCase() === "no-cache") ??
        false
      return json(
        yield* requests
          .list(input)
          .pipe(Effect.provideService(BypassGitHubCache, bypass)),
      )
    },
    Effect.timeoutOrElse({
      duration: "25 seconds",
      orElse: () =>
        Effect.fail(new M.GitHubUnavailable({ reason: "unavailable" })),
    }),
    Effect.catchTags({
      AuthenticationError: (error) =>
        Effect.succeed(
          json(
            { error: { reason: "dashboard_unauthorized" } },
            error.reason === "unauthenticated" ? 401 : 403,
          ),
        ),
      GitHubUnavailable: (error) =>
        Effect.succeed(
          json(
            { error: { reason: error.reason } },
            failureStatus(error.reason),
          ),
        ),
    }),
  )
})
