import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing"
import { Locator, TestHost } from "@effect/ui/testing"
import { expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { App } from "../src/app.ts"
import { HostPanel } from "../src/host/panel.ts"
import {
  activityCursor,
  hostStatus,
  olderActivity,
  recentActivity,
  sentryPage,
} from "./projection-fixtures.ts"

const transport = (respond: (url: URL) => Response) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) =>
      Effect.sync(() => {
        expect(request.method).toBe("GET")
        expect(request.headers["authorization"]).toBeUndefined()
        return HttpClientResponse.fromWeb(request, respond(url))
      }),
    ).pipe(
      HttpClient.mapRequest(
        HttpClientRequest.prependUrl("http://127.0.0.1:4320"),
      ),
    ),
  )

it.effect(
  "shows missing host configuration and signal reasons, then marks a retained refresh as stale",
  () =>
    Effect.gen(function* () {
      let mode: "off" | "ready" | "down" = "off"
      let reads = 0
      const api = transport((url) => {
        expect(url.pathname).toBe("/api/host")
        reads++
        if (mode === "off") {
          return Response.json(
            { error: { reason: "not_configured" } },
            { status: 503 },
          )
        }
        if (mode === "down") return new Response(null, { status: 503 })
        return Response.json(hostStatus)
      })

      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(HostPanel, {})
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Not configured" }))
          .toExist()
        yield* play
          .expect(HtmlLocator.role("region", { name: "CPU and load" }))
          .toBeAbsent()
        mode = "ready"
        yield* play.click(HtmlLocator.role("button", { name: "Refresh host" }))
        yield* play
          .expect(Locator.text("Freshness at last read: fresh"))
          .toExist()
        yield* play
          .expect(Locator.text("Reported overall state: partial"))
          .toExist()
        yield* play.expect(Locator.text("1970-01-01T00:00:01.000Z")).toExist()
        yield* play
          .expect(
            Locator.inside(
              HtmlLocator.role("region", { name: "CPU and load" }),
              Locator.text("Unavailable: first_sample"),
            ),
          )
          .toExist()
        yield* play
          .expect(
            Locator.inside(
              HtmlLocator.role("region", { name: "CPU and load" }),
              Locator.text("0.0%"),
            ),
          )
          .toBeAbsent()
        yield* play.expect(Locator.text("25.0%")).toExist()
        yield* play.expect(Locator.text("0.25%")).toExist()
        yield* play.expect(Locator.text("2.00 GiB")).toExist()
        mode = "down"
        yield* play.click(HtmlLocator.role("button", { name: "Refresh host" }))
        yield* play
          .expect(Locator.text("This snapshot is stale, not live status."))
          .toExist()
        yield* play.expect(Locator.text("2.00 GiB")).toExist()
        expect(reads).toBe(3)
      }).pipe(Effect.provide(Layer.mergeAll(api, TestHost.layer())))
    }),
)

it.effect(
  "preserves metadata cursors and stale views without treating unfinished turns or scheduled alerts as execution",
  () =>
    Effect.gen(function* () {
      let activityDown = false
      const beforeValues: Array<string | null> = []
      const afterValues: Array<string | null> = []
      const api = transport((url) => {
        if (url.pathname === "/api/todos") {
          return Response.json({ tasks: [], next: null })
        }
        expect(url.searchParams.get("limit")).toBe("20")
        if (url.pathname === "/api/activity") {
          const before = url.searchParams.get("before")
          beforeValues.push(before)
          if (activityDown) return new Response(null, { status: 503 })
          if (before === null) return Response.json(recentActivity)
          expect(before).toBe(JSON.stringify(activityCursor))
          return Response.json(olderActivity)
        }
        expect(url.pathname).toBe("/api/sentry")
        const after = url.searchParams.get("after")
        afterValues.push(after)
        return Response.json(
          after === null ? sentryPage : { alerts: [], next: null },
        )
      })

      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, {})
        yield* play.click(HtmlLocator.role("button", { name: "Activity" }))
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Unfinished" }))
          .toExist()
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Running" }))
          .toBeAbsent()
        yield* play.expect(Locator.text("Not recorded")).toExist()
        yield* play.click(
          HtmlLocator.role("button", { name: "Older activity" }),
        )
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Answered" }))
          .toExist()
        activityDown = true
        yield* play.click(
          HtmlLocator.role("button", { name: "Refresh activity" }),
        )
        yield* play
          .expect(Locator.text("This snapshot is stale, not live status."))
          .toExist()
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Answered" }))
          .toExist()
        yield* play.expect(Locator.text("Activity page 2")).toExist()
        yield* play.click(HtmlLocator.role("button", { name: "Sentry" }))
        yield* play.expect(Locator.text("Pending: admitted")).toExist()
        yield* play
          .expect(Locator.text("Scheduled: native timer accepted"))
          .toExist()
        yield* play
          .expect(Locator.text("not that investigation started or completed"))
          .toExist()
        yield* play.click(HtmlLocator.role("button", { name: "Next alerts" }))
        yield* play.expect(Locator.text("Sentry page 2")).toExist()
        yield* play
          .expect(
            Locator.text("This is not evidence that Sentry has no issues."),
          )
          .toExist()
        yield* play.click(
          HtmlLocator.role("button", { name: "Refresh Sentry" }),
        )
        expect(afterValues).toEqual([
          null,
          "delivery-scheduled",
          "delivery-scheduled",
        ])
        yield* play.click(HtmlLocator.role("button", { name: "Activity" }))
        yield* play.expect(Locator.text("Activity page 2")).toExist()
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Answered" }))
          .toExist()
        activityDown = false
        yield* play.click(
          HtmlLocator.role("button", { name: "Refresh activity" }),
        )
        yield* play
          .expect(Locator.text("This snapshot is stale, not live status."))
          .toBeAbsent()
        expect(beforeValues).toEqual([
          null,
          JSON.stringify(activityCursor),
          JSON.stringify(activityCursor),
          JSON.stringify(activityCursor),
        ])
      }).pipe(Effect.provide(Layer.mergeAll(api, TestHost.layer())))
    }),
)
