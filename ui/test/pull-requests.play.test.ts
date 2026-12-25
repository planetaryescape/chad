import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing"
import { Router } from "@effect/ui"
import { Locator, TestHost } from "@effect/ui/testing"
import { expect, it } from "@effect/vitest"
import { Effect, Layer, Option } from "effect"
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http"
import { TestClock } from "effect/testing"
import { App } from "../src/app.ts"
import { dashboardHost, navigate } from "./navigation.ts"
import { AppRoute } from "../src/routes.ts"

it.effect(
  "reads open PRs, pages and filters them, and retains stale results on a failed refresh",
  () =>
    Effect.gen(function* () {
      let mode: "off" | "ready" | "limited" = "off"
      const reads: Array<{
        scope: string | null
        after: string | null
        refresh: boolean
      }> = []
      const api = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request, url) =>
          Effect.sync(() => {
            expect(request.method).toBe("GET")
            expect(request.headers.authorization).toBeUndefined()
            if (url.pathname === "/api/todos")
              return HttpClientResponse.fromWeb(
                request,
                Response.json({ tasks: [], next: null }),
              )
            expect(url.pathname).toBe("/api/pull-requests")
            reads.push({
              scope: url.searchParams.get("scope"),
              after: url.searchParams.get("after"),
              refresh: request.headers["cache-control"] === "no-cache",
            })
            if (mode !== "ready")
              return HttpClientResponse.fromWeb(
                request,
                Response.json(
                  {
                    error: {
                      reason:
                        mode === "off" ? "not_configured" : "rate_limited",
                    },
                  },
                  { status: 503 },
                ),
              )
            const second = url.searchParams.has("after")
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                account: "owner",
                owners: ["owner", "team"],
                coverageLimited: false,
                searchLimited: false,
                total: 31,
                next: second ? null : "next-page",
                requests: [
                  {
                    repository: "team/app",
                    number: second ? 13 : 12,
                    title: second ? "A second change" : "Update dependencies",
                    author: "dependabot",
                    draft: false,
                    updatedAt: "2026-12-21T12:00:00Z",
                    url: `https://github.com/team/app/pull/${second ? 13 : 12}`,
                    review: null,
                    checks: null,
                    additions: 2,
                    deletions: 1,
                    changedFiles: 1,
                    head: "a".repeat(40),
                    base: "b".repeat(40),
                  },
                ],
              }),
            )
          }).pipe(
            Effect.tap(() =>
              Effect.gen(function* () {
                if (url.pathname !== "/api/pull-requests") return
                const options = yield* Effect.serviceOption(
                  FetchHttpClient.RequestInit,
                )
                expect(Option.getOrUndefined(options)).toMatchObject({
                  cache: "default",
                  credentials: "same-origin",
                  redirect: "error",
                })
              }),
            ),
          ),
        ).pipe(
          HttpClient.mapRequest(
            HttpClientRequest.prependUrl("http://127.0.0.1:4320"),
          ),
        ),
      )
      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, {})
        const router = yield* Router.Router
        yield* navigate("Pull requests")
        expect(router.location().url).toBe("/pull-requests")
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Connect GitHub" }))
          .toExist()
        mode = "ready"
        yield* play.click(
          HtmlLocator.role("button", { name: "Refresh pull requests" }),
        )
        yield* play
          .expect(HtmlLocator.role("button", { name: "Update dependencies" }))
          .toExist()
        expect(reads.at(-1)?.refresh).toBe(true)
        yield* play.expect(Locator.text("No checks reported")).toExist()
        yield* play.expect(Locator.text("No review decision")).toExist()
        yield* play.click(
          HtmlLocator.role("button", { name: "Next pull requests" }),
        )
        yield* TestClock.adjust("300 millis").pipe(
          Effect.andThen(TestHost.settle),
        )
        yield* play
          .expect(HtmlLocator.role("button", { name: "A second change" }))
          .toExist()
        expect(reads.at(-1)?.refresh).toBe(false)
        yield* play.expect(Locator.text("Page 2")).toExist()
        expect(router.location().url).toContain("after=next-page")
        expect(router.location().url).toContain("page=2")
        yield* router.back.pipe(Effect.andThen(TestHost.settle))
        yield* play.expect(Locator.text("Page 1")).toExist()
        yield* router.forward.pipe(Effect.andThen(TestHost.settle))
        yield* play.expect(Locator.text("Page 2")).toExist()
        mode = "limited"
        yield* play.click(
          HtmlLocator.role("button", { name: "Refresh pull requests" }),
        )
        yield* play
          .expect(
            Locator.text(
              "Last successful read retained below. These results are stale.",
            ),
          )
          .toExist()
        yield* play
          .expect(HtmlLocator.role("button", { name: "A second change" }))
          .toExist()
        mode = "ready"
        yield* play.click(
          HtmlLocator.role("button", { name: "My repositories" }),
        )
        yield* TestClock.adjust("300 millis").pipe(
          Effect.andThen(TestHost.settle),
        )
        yield* play.expect(Locator.text("Page 1")).toExist()
        expect(router.location().url).toBe("/pull-requests?scope=owned")
        yield* play
          .expect(HtmlLocator.role("button", { name: "Update dependencies" }))
          .toExist()
        yield* play.click(
          HtmlLocator.role("button", { name: "Load more pull requests" }),
        )
        yield* play
          .expect(HtmlLocator.role("button", { name: "Update dependencies" }))
          .toExist()
        yield* play
          .expect(HtmlLocator.role("button", { name: "A second change" }))
          .toExist()
        expect(reads).toEqual([
          { scope: "all", after: null, refresh: false },
          { scope: "all", after: null, refresh: true },
          { scope: "all", after: "next-page", refresh: false },
          { scope: "all", after: "next-page", refresh: true },
          { scope: "owned", after: null, refresh: false },
          { scope: "owned", after: "next-page", refresh: false },
        ])
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            api,
            dashboardHost(),
            Layer.succeed(FetchHttpClient.RequestInit, {
              cache: "no-store",
              credentials: "same-origin",
              redirect: "error",
            }),
          ),
        ),
      )
    }),
)

it.effect(
  "opens a PR directly from its URL and restores its file and layout through browser history",
  () =>
    Effect.gen(function* () {
      const requested: Array<string> = []
      const api = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request, url) =>
          Effect.sync(() => {
            requested.push(url.pathname)
            if (url.pathname === "/api/todos")
              return HttpClientResponse.fromWeb(
                request,
                Response.json({ tasks: [], next: null }),
              )
            expect(url.pathname).toBe("/api/pull-requests/detail")
            expect(url.searchParams.get("repository")).toBe("team/app")
            expect(url.searchParams.get("number")).toBe("12")
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                request: {
                  repository: "team/app",
                  number: 12,
                  title: "A linked change",
                  author: "owner",
                  draft: false,
                  updatedAt: "2026-12-21T12:00:00Z",
                  url: "https://github.com/team/app/pull/12",
                  review: null,
                  checks: null,
                  additions: 2,
                  deletions: 2,
                  changedFiles: 2,
                  head: "a".repeat(40),
                  base: "b".repeat(40),
                },
                files: ["src/main.ts", "README.md"].map((path) => ({
                  path,
                  previousPath: null,
                  status: "modified",
                  additions: 1,
                  deletions: 1,
                  patch: "@@ -1 +1 @@\n-old\n+new",
                })),
                nextPage: null,
                filesLimited: false,
              }),
            )
          }),
        ).pipe(
          HttpClient.mapRequest(
            HttpClientRequest.prependUrl("http://127.0.0.1:4320"),
          ),
        ),
      )
      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, Router.props(AppRoute))
        const router = yield* Router.Router
        yield* play
          .expect(HtmlLocator.role("heading", { name: "A linked change" }))
          .toExist()
        yield* play
          .expect(HtmlLocator.role("region", { name: "Diff for README.md" }))
          .toExist()
        yield* play.click(HtmlLocator.role("button", { name: "Split" }))
        expect(router.location().url).not.toContain("layout=unified")
        expect(router.location().url).toContain("file=README.md")
        yield* navigate("Tasks")
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Tasks" }))
          .toExist()
        yield* router.back.pipe(Effect.andThen(TestHost.settle))
        yield* play
          .expect(HtmlLocator.role("region", { name: "Diff for README.md" }))
          .toExist()
        expect(router.location().url).toContain("/pull-requests/team/app/12")
        expect(router.location().url).not.toContain("layout=unified")
        expect(router.location().url).toContain("file=README.md")
        yield* router.forward.pipe(Effect.andThen(TestHost.settle))
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Tasks" }))
          .toExist()
        expect(
          requested.filter((path) => path === "/api/pull-requests/detail"),
        ).toHaveLength(1)
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            api,
            dashboardHost(
              "/pull-requests/team/app/12?file=README.md&layout=unified",
            ),
          ),
        ),
      )
    }),
)
