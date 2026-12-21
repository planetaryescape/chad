import { Router } from "@effect/ui"
import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing"
import { Locator, TestHost } from "@effect/ui/testing"
import { expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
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
  "searches a page, sends one batch, keeps stale records visible, and follows the cursor",
  () =>
    Effect.gen(function* () {
      let unavailable = false
      const writes: Array<unknown> = []
      const cursors: Array<string | null> = []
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
        const after = url.searchParams.get("after")
        cursors.push(after)
        if (unavailable) {
          return Response.json(
            { error: { reason: "storage" } },
            { status: 503 },
          )
        }
        return Response.json(after === null ? firstPage : lastPage)
      })

      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, {})
        yield* play
          .expect(HtmlLocator.role("heading", { name: firstTask.title }))
          .toExist()
        expect((yield* Router.Router).location().url).toBe("/")
        yield* play
          .expect(HtmlLocator.role("link", { name: "Catalog" }))
          .toBeAbsent()
        yield* play.type(HtmlLocator.label("Search this page"), "host metrics")
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Review Sentry issue" }))
          .toBeAbsent()
        yield* play.click(HtmlLocator.label(`Select ${firstTask.title}`))
        yield* play.expect(Locator.text("1 selected on this page")).toExist()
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
        yield* play.type(HtmlLocator.label("Search this page"), "")
        yield* play.click(HtmlLocator.role("button", { name: "Next page" }))
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Later saved task" }))
          .toExist()
        yield* play
          .expect(HtmlLocator.role("heading", { name: firstTask.title }))
          .toBeAbsent()
        yield* play
          .expect(HtmlLocator.role("button", { name: "Next page" }))
          .toBeDisabled()
        expect(cursors).toContain(firstPage.next)
        expect(writes).toHaveLength(1)

        yield* navigate("Host")
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Mounted host metrics" }))
          .toExist()
        yield* navigate("Tasks")
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Later saved task" }))
          .toExist()
        yield* play
          .expect(HtmlLocator.role("button", { name: "Next page" }))
          .toBeDisabled()
        expect(writes).toHaveLength(1)
      }).pipe(Effect.provide(Layer.mergeAll(api, dashboardHost("/catalog"))))
    }),
)
