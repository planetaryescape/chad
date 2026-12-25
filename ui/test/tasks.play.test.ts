import { Router } from "@effect/ui"
import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing"
import { Locator, TestHost } from "@effect/ui/testing"
import { expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { App } from "../src/app.ts"
import { dashboardHost, navigate } from "./navigation.ts"
import { firstPage, firstTask, lastPage } from "./fixtures.ts"
import { hostStatus } from "./projection-fixtures.ts"

const transport = (
  respond: (request: HttpClientRequest.HttpClientRequest, url: URL) => Response,
) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) =>
      Effect.sync(() =>
        HttpClientResponse.fromWeb(request, respond(request, url)),
      ),
    ).pipe(
      HttpClient.mapRequest(
        HttpClientRequest.prependUrl("http://127.0.0.1:4320"),
      ),
    ),
  )

it.effect(
  "loads past the first 100 tasks, runs server-side search and filters in the URL, sends one batch, and keeps stale records visible",
  () =>
    Effect.gen(function* () {
      let unavailable = false
      const writes: Array<unknown> = []
      const reads: Array<URLSearchParams> = []
      const api = transport((request, url) => {
        if (request.method === "POST") {
          expect(url.pathname).toBe("/api/todos/triage")
          expect(request.body._tag).toBe("Uint8Array")
          if (request.body._tag === "Uint8Array") {
            const body: unknown = JSON.parse(
              new TextDecoder().decode(request.body.body),
            )
            writes.push(body)
          }
          return Response.json(
            { error: { reason: "conflict" } },
            { status: 409 },
          )
        }
        expect(request.method).toBe("GET")
        if (url.pathname === "/api/host") return Response.json(hostStatus)
        expect(url.pathname).toBe("/api/todos")
        expect(url.searchParams.get("limit")).toBe("100")
        reads.push(new URLSearchParams(url.searchParams))
        if (unavailable) {
          return Response.json(
            { error: { reason: "storage" } },
            { status: 503 },
          )
        }
        const query = url.searchParams.get("query")?.toLowerCase() ?? null
        const after = url.searchParams.get("after")
        if (query !== null) {
          const all = [...firstPage.tasks, ...lastPage.tasks]
          return Response.json({
            tasks: all.filter((task) =>
              `${task.id} ${task.title} ${task.description}`
                .toLowerCase()
                .includes(query),
            ),
            next: null,
          })
        }
        return Response.json(after === null ? firstPage : lastPage)
      })

      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, {})
        const router = yield* Router.Router
        yield* play
          .expect(HtmlLocator.role("heading", { name: firstTask.title }))
          .toExist()
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Later saved task" }))
          .toExist()
        expect(reads.map((params) => params.get("after"))).toEqual([
          null,
          firstPage.next,
        ])
        expect(router.location().url).toBe("/")
        yield* play
          .expect(HtmlLocator.role("link", { name: "Catalog" }))
          .toBeAbsent()

        yield* play.type(HtmlLocator.label("Search tasks"), "host metrics")
        yield* TestClock.adjust("200 millis").pipe(
          Effect.andThen(TestHost.settle),
        )
        expect(reads.at(-1)?.get("query")).toBe("host metrics")
        expect(
          new URL(router.location().url, "http://127.0.0.1").searchParams.get(
            "q",
          ),
        ).toBe("host metrics")
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Review Sentry issue" }))
          .toBeAbsent()

        yield* play.click(HtmlLocator.label(`Select ${firstTask.title}`))
        yield* play.expect(Locator.text("1 selected")).toExist()
        yield* play.click(
          HtmlLocator.role("button", { name: "Complete selected" }),
        )
        expect(writes).toHaveLength(0)
        yield* play.click(
          HtmlLocator.role("button", { name: "Confirm change" }),
        )
        expect(writes).toEqual([
          {
            changes: [
              {
                _tag: "Complete",
                id: firstTask.id,
                expectedRevision: firstTask.revision,
              },
            ],
          },
        ])
        yield* play
          .expect(HtmlLocator.role("alert"))
          .toHaveText(/changed elsewhere/)
        yield* play
          .expect(HtmlLocator.role("heading", { name: firstTask.title }))
          .toExist()
        yield* play
          .expect(HtmlLocator.role("button", { name: "Complete selected" }))
          .toBeDisabled()

        unavailable = true
        yield* play.click(
          HtmlLocator.role("button", { name: "Refresh & discard draft" }),
        )
        yield* play
          .expect(
            Locator.text("Any tasks below are from the last successful read"),
          )
          .toExist()
        yield* play
          .expect(HtmlLocator.role("heading", { name: firstTask.title }))
          .toExist()
        expect(writes).toHaveLength(1)

        unavailable = false
        yield* play.click(
          HtmlLocator.role("button", { name: "Refresh & discard draft" }),
        )
        yield* play
          .expect(HtmlLocator.role("button", { name: "Refresh tasks" }))
          .toExist()
        yield* play.click(HtmlLocator.role("button", { name: "Clear" }))
        expect(router.location().url).toBe("/")
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Later saved task" }))
          .toExist()

        yield* play.click(
          Locator.inside(
            HtmlLocator.role("region", { name: "Waiting tasks" }),
            HtmlLocator.role("button", { name: "chad" }),
          ),
        )
        expect(
          new URL(router.location().url, "http://127.0.0.1").searchParams.get(
            "project",
          ),
        ).toBe("chad")
        yield* play.click(HtmlLocator.role("button", { name: "Clear" }))
        expect(router.location().url).toBe("/")

        yield* navigate("Host")
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Mounted host metrics" }))
          .toExist()
        yield* navigate("Tasks")
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Later saved task" }))
          .toExist()
        expect(writes).toHaveLength(1)
      }).pipe(Effect.provide(Layer.mergeAll(api, dashboardHost("/catalog"))))
    }),
)
