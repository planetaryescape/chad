import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing"
import { Locator, TestHost } from "@effect/ui/testing"
import { expect, it } from "@effect/vitest"
import { Effect, Layer, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { App } from "../src/app.ts"
import { AppRoute } from "../src/routes.ts"
import { Machine, PairDetail } from "../src/workers/domain.ts"
import { WorkersPanel } from "../src/workers/panel.ts"
import { dashboardHost } from "./navigation.ts"

const desktop: Machine = {
  machineId: "desktop",
  name: "Desktop",
  capabilities: ["model", "tools"],
  readyCapabilities: ["model"],
  incarnationId: "boot-1",
  revoked: false,
  draining: false,
  presence: "Connected",
  lastSeenAt: 0,
  revision: 7,
}
const pending: PairDetail = {
  id: "c7420d38-4ae1-4f7f-a8d6-547701a74d03",
  code: "A12BCD34",
  name: "New laptop",
  machineId: "laptop",
  capabilities: ["model", "tools"],
  approvedCapabilities: [],
  state: "Pending",
  expiresAt: 600_000,
  revision: 1,
}

const transport = (respond: (path: string, body: unknown) => Response) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) =>
      Effect.sync(() => {
        expect(request.method).toBe("POST")
        expect(request.headers["content-type"]).toContain("application/json")
        let body: unknown = null
        if (request.body._tag === "Uint8Array")
          body = JSON.parse(new TextDecoder().decode(request.body.body))
        return HttpClientResponse.fromWeb(request, respond(url.pathname, body))
      }),
    ).pipe(
      HttpClient.mapRequest(
        HttpClientRequest.prependUrl("https://chad.example"),
      ),
    ),
  )

const button = (name: string) => HtmlLocator.role("button", { name })

it.effect(
  "reviews the CLI-linked code and approves only the explicitly selected capability, then waits for check-in",
  () =>
    Effect.gen(function* () {
      const decisions: Array<unknown> = []
      let pair = pending
      let registryReads = 0
      const api = transport((path, body) => {
        if (path === "/api/machines/list") {
          registryReads++
          return Response.json({
            machines:
              pair.state === "Approved"
                ? [
                    {
                      ...desktop,
                      name: "New laptop",
                      machineId: "laptop",
                      incarnationId: null,
                      capabilities: ["model"],
                      readyCapabilities: [],
                    },
                  ]
                : [],
            next: null,
          })
        }
        if (path === "/api/workers/pair/review") {
          expect(body).toEqual({ code: pending.code })
          return Response.json(pair)
        }
        expect(path).toBe("/api/workers/pair/approve")
        decisions.push(body)
        pair = {
          ...pending,
          state: "Approved",
          approvedCapabilities: ["model"],
          revision: 2,
        }
        return Response.json(pair)
      })
      yield* Effect.gen(function* () {
        const route = AppRoute.Workers({ search: { pair: pending.code } })
        const play = yield* HtmlPlay.make(App, { route })
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Workers" }))
          .toExist()
        yield* play
          .expect(HtmlLocator.label("Pairing code"))
          .toHaveValue(pending.code)
        yield* play.click(button("Review request"))
        yield* play.expect(Locator.text(pending.name)).toExist()
        yield* play.expect(Locator.text(pending.machineId)).toExist()
        yield* play.expect(button("Approve worker")).toBeDisabled()
        yield* play.click(
          HtmlLocator.label("I checked the code, machine name and ID"),
        )
        // A worker may join without permission for any plugin.
        yield* play.expect(button("Approve worker")).toBeDisabled(false)
        yield* play.click(HtmlLocator.label("Allow model"))
        yield* play.click(button("Approve worker"))
        yield* play
          .expect(
            Locator.text(
              "Approved — waiting for worker collection and first check-in. Approval is not readiness.",
            ),
          )
          .toExist()
        yield* play.expect(button("Approve worker")).toBeAbsent()
        yield* play.click(button("‹ Workers"))
        yield* play.expect(Locator.text("Awaiting first check-in")).toExist()
        yield* play.expect(Locator.text("Fresh contact")).toBeAbsent()
        expect(registryReads).toBeGreaterThanOrEqual(2)
        expect(decisions).toEqual([
          { id: pending.id, expectedRevision: 1, capabilities: ["model"] },
        ])
      }).pipe(
        Effect.provide(
          Layer.mergeAll(api, dashboardHost(`/workers?pair=${pending.code}`)),
        ),
      )
    }),
)

it.effect(
  "approves only the displayed connector tenure and shows communication authority without executor controls",
  () =>
    Effect.gen(function* () {
      const connector = {
        workspaceId: "personal",
        connectionId: "discord",
        ownershipGeneration: 3,
      }
      let pair: PairDetail = {
        ...pending,
        name: "Hetzner",
        machineId: "hetzner",
        capabilities: [],
        connector,
      }
      const decisions: Array<unknown> = []
      const api = transport((path, body) => {
        if (path === "/api/machines/list")
          return Response.json({
            machines: [
              {
                ...desktop,
                role: "Connector",
                name: "Hetzner",
                machineId: "hetzner",
                capabilities: [],
                readyCapabilities: [],
                incarnationId: null,
              },
            ],
            next: null,
          })
        if (path === "/api/workers/pair/review") return Response.json(pair)
        expect(path).toBe("/api/workers/pair/approve")
        decisions.push(body)
        pair = { ...pair, state: "Approved", revision: 2 }
        return Response.json(pair)
      })
      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(WorkersPanel, {})
        yield* play.expect(button("Drain Hetzner")).toBeAbsent()
        yield* play.expect(button("Revoke Hetzner…")).toExist()
        yield* play.expect(Locator.text("Communication only")).toExist()
        yield* play.click(button("Add worker"))
        yield* play.type(HtmlLocator.label("Pairing code"), pending.code)
        yield* play.click(button("Review request"))
        yield* play
          .expect(Locator.text("personal / discord · generation 3"))
          .toExist()
        yield* play.expect(button("Approve worker")).toBeDisabled()
        yield* play.expect(HtmlLocator.label("Allow model")).toBeAbsent()
        yield* play.click(
          HtmlLocator.label("I checked the code, machine name and ID"),
        )
        yield* play.click(button("Approve worker"))
        expect(decisions).toEqual([
          { id: pair.id, expectedRevision: 1, capabilities: [], connector },
        ])
        yield* play.expect(button("Approve worker")).toBeAbsent()
      }).pipe(Effect.provide(Layer.mergeAll(api, dashboardHost())))
    }),
)

it.effect(
  "denies a reviewed request and blocks an expired or conflicting approval until another review",
  () =>
    Effect.gen(function* () {
      let pair = pending
      let deny = false
      const decisions: Array<{ path: string; body: unknown }> = []
      const api = transport((path, body) => {
        if (path === "/api/machines/list")
          return Response.json({ machines: [], next: null })
        if (path === "/api/workers/pair/review") return Response.json(pair)
        decisions.push({ path, body })
        if (!deny) return new Response(null, { status: 409 })
        pair = { ...pair, state: "Denied", revision: 2 }
        return Response.json(pair)
      })
      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(WorkersPanel, {})
        yield* play.click(button("Add worker"))
        yield* play.type(HtmlLocator.label("Pairing code"), "a12bcd34")
        yield* play.click(button("Review request"))
        yield* play.click(HtmlLocator.label("Allow tools"))
        yield* play.click(
          HtmlLocator.label("I checked the code, machine name and ID"),
        )
        yield* play.click(button("Approve worker"))
        yield* play
          .expect(HtmlLocator.role("alert"))
          .toHaveText(/changed elsewhere/)
        yield* play.expect(button("Approve worker")).toBeDisabled()
        yield* play.expect(button("Deny request")).toBeDisabled()
        pair = { ...pending, expiresAt: -1 }
        yield* play.click(button("Review request"))
        yield* play
          .expect(
            Locator.text("Expired — start a new join request on the worker."),
          )
          .toExist()
        yield* play.expect(button("Approve worker")).toBeDisabled()
        yield* play.expect(button("Deny request")).toBeDisabled()
        pair = pending
        deny = true
        yield* play.click(button("Review request"))
        yield* play.click(button("Deny request"))
        yield* play
          .expect(
            Locator.text(
              "Request denied. No access was approved by this decision.",
            ),
          )
          .toExist()
        expect(decisions).toEqual([
          {
            path: "/api/workers/pair/approve",
            body: {
              id: pending.id,
              expectedRevision: 1,
              capabilities: ["tools"],
            },
          },
          {
            path: "/api/workers/pair/deny",
            body: { id: pending.id, expectedRevision: 1 },
          },
        ])
      }).pipe(Effect.provide(Layer.mergeAll(api, dashboardHost())))
    }),
)

it.effect(
  "drains and resumes at the displayed revisions, paginates, retains stale observations and confirms revocation",
  () =>
    Effect.gen(function* () {
      let machine = desktop
      let down = false
      const cursors: Array<unknown> = []
      const decisions: Array<{ path: string; body: unknown }> = []
      const api = transport((path, body) => {
        if (path === "/api/machines/list") {
          if (down) return new Response(null, { status: 503 })
          const input = Schema.decodeUnknownSync(
            Schema.Struct({
              after: Schema.NullOr(Schema.String),
              limit: Schema.Number,
            }),
          )(body)
          cursors.push(input.after)
          expect(input.limit).toBe(20)
          if (input.after !== null)
            return Response.json({
              machines: [
                {
                  ...desktop,
                  name: "Later",
                  machineId: "later",
                  presence: "ContactLost",
                },
              ],
              next: null,
            })
          return Response.json({ machines: [machine], next: "desktop" })
        }
        decisions.push({ path, body })
        if (path === "/api/machines/set-draining") {
          const input = Schema.decodeUnknownSync(
            Schema.Struct({ draining: Schema.Boolean }),
          )(body)
          machine = {
            ...machine,
            draining: input.draining,
            revision: machine.revision + 1,
          }
          return Response.json(machine)
        }
        expect(path).toBe("/api/machines/revoke")
        machine = { ...machine, revoked: true }
        return Response.json(null)
      })
      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(WorkersPanel, {})
        yield* play.expect(Locator.text("Fresh contact")).toExist()
        yield* play.click(button("Drain Desktop"))
        yield* play
          .expect(Locator.text("Drained · no new assignments"))
          .toExist()
        yield* play.click(button("Resume Desktop"))
        yield* play.expect(button("Drain Desktop")).toBeDisabled(false)
        yield* play.click(button("Next workers"))
        yield* play.expect(Locator.text("Disconnected")).toExist()
        yield* play.click(button("Previous workers"))
        yield* play.expect(button("Drain Desktop")).toBeDisabled(false)
        down = true
        yield* play.click(button("Refresh workers"))
        yield* play
          .expect(HtmlLocator.role("alert"))
          .toHaveText(/retained observations are stale/)
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Desktop" }))
          .toExist()
        yield* play.expect(button("Drain Desktop")).toBeDisabled()
        yield* play.expect(button("Revoke Desktop…")).toBeDisabled()
        down = false
        yield* play.click(button("Refresh workers"))
        yield* play.click(button("Revoke Desktop…"))
        yield* play.expect(button("Confirm revocation")).toBeDisabled()
        yield* play.type(HtmlLocator.label("Machine ID to revoke"), "Desktop")
        yield* play.expect(button("Confirm revocation")).toBeDisabled()
        yield* play.type(HtmlLocator.label("Machine ID to revoke"), "desktop")
        yield* play.click(button("Confirm revocation"))
        yield* play.expect(Locator.text("Revoked")).toExist()
        yield* play.expect(button("Drain Desktop")).toBeAbsent()
        expect(cursors).toContain("desktop")
        expect(decisions).toEqual([
          {
            path: "/api/machines/set-draining",
            body: { machineId: "desktop", expectedRevision: 7, draining: true },
          },
          {
            path: "/api/machines/set-draining",
            body: {
              machineId: "desktop",
              expectedRevision: 8,
              draining: false,
            },
          },
          { path: "/api/machines/revoke", body: { machineId: "desktop" } },
        ])
      }).pipe(Effect.provide(Layer.mergeAll(api, dashboardHost())))
    }),
)

it.effect(
  "ages stored Connected contact after 90 seconds even when the registry still responds",
  () =>
    Effect.gen(function* () {
      const api = transport(() =>
        Response.json({ machines: [desktop], next: null }),
      )
      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(WorkersPanel, {})
        yield* play.expect(Locator.text("Fresh contact")).toExist()
        yield* TestClock.adjust("95 seconds").pipe(
          Effect.andThen(TestHost.settle),
        )
        yield* play.expect(Locator.text("Contact stale")).toExist()
        yield* play.expect(Locator.text("Fresh contact")).toBeAbsent()
        yield* play
          .expect(
            Locator.inside(
              HtmlLocator.role("article", { name: "Worker Desktop" }),
              Locator.text("None"),
            ),
          )
          .toExist()
      }).pipe(Effect.provide(Layer.mergeAll(api, dashboardHost())))
    }),
)
