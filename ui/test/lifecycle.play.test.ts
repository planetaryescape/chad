import {
  HtmlLocator,
  HtmlPlay,
  TestGlobalEvents,
} from "@effect/ui/html/testing"
import { Locator, TestHost } from "@effect/ui/testing"
import { expect, it } from "@effect/vitest"
import { Deferred, Effect, Layer } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { App } from "../src/app.ts"
import { dashboardHost, navigate } from "./navigation.ts"
import { InitialWindowFocus } from "../src/lifecycle/browser-activity.ts"
import { firstPage, firstTask } from "./fixtures.ts"
import {
  hostStatus,
  recentActivity,
  sentryPage,
} from "./projection-fixtures.ts"

const transport = (
  respond: (
    request: HttpClientRequest.HttpClientRequest,
    url: URL,
  ) => Effect.Effect<Response>,
) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) =>
      respond(request, url).pipe(
        Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
      ),
    ).pipe(
      HttpClient.mapRequest(
        HttpClientRequest.prependUrl("http://127.0.0.1:4320"),
      ),
    ),
  )

const button = (name: string) => HtmlLocator.role("button", { name })
const focus = (event: "focus" | "blur") =>
  TestGlobalEvents.fire("window", event).pipe(Effect.andThen(TestHost.settle))
const advance = (duration: Parameters<typeof TestClock.adjust>[0]) =>
  TestClock.adjust(duration).pipe(Effect.andThen(TestHost.settle))

it.effect(
  "refreshes catalog without resetting the selected graph or drafts",
  () =>
    Effect.gen(function* () {
      const calls: Array<string> = []
      let snapshot = {
        revision: 1,
        projects: [
          {
            id: "effort",
            name: "Saved effort",
            description: "Original",
            state: "active",
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        tags: [],
        memberships: [],
        tagAssignments: [],
        relationships: [],
        legacyMappings: [],
      }
      const api = transport((request, url) =>
        Effect.sync(() => {
          calls.push(`${request.method} ${url.pathname}`)
          if (url.pathname === "/api/todos") return Response.json(firstPage)
          if (url.pathname === "/api/catalog") return Response.json(snapshot)
          const nodes = [
            {
              entity: { kind: "project", id: "effort" },
              title: "Saved effort",
              excerpt: "Original",
              state: "active",
              legacyProject: null,
              projectIds: [],
              tagIds: [],
              revision: snapshot.revision,
            },
          ]
          if (url.pathname === "/api/catalog/neighborhood")
            return Response.json({
              revision: snapshot.revision,
              nodes,
              relationships: [],
              memberships: [],
              truncated: false,
            })
          expect(url.pathname).toBe("/api/catalog/query")
          return Response.json({
            revision: snapshot.revision,
            nodes,
            next: null,
          })
        }),
      )
      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, {})
        yield* navigate("Catalog")
        yield* play.click(button("Inspect project:effort"))
        yield* play.click(button("Edit project"))
        yield* play.type(HtmlLocator.label("Project name"), "Unsent project")
        yield* play.type(HtmlLocator.label("Tag ID"), "unsent")
        snapshot = {
          ...snapshot,
          revision: 2,
          projects: [
            {
              ...snapshot.projects[0],
              id: "effort",
              name: "Changed elsewhere",
              description: "Changed",
              state: "active",
              createdAt: 1,
              updatedAt: 2,
            },
          ],
        }
        yield* advance("30 seconds")
        yield* play
          .expect(HtmlLocator.label("Project name"))
          .toHaveValue("Unsent project")
        yield* play.expect(HtmlLocator.label("Tag ID")).toHaveValue("unsent")
        yield* play.expect(button("Save project changes")).toBeDisabled()
        yield* play
          .expect(Locator.text("Your draft is preserved; saving is blocked."))
          .toExist()
        yield* play
          .expect(
            HtmlLocator.role("heading", { name: "Related to Saved effort" }),
          )
          .toExist()
        const beforeHidden = calls.length
        yield* focus("blur")
        yield* advance("1 minute")
        expect(calls).toHaveLength(beforeHidden)
        yield* navigate("Tasks")
        yield* focus("focus")
        const beforeReturn = calls.length
        yield* navigate("Catalog")
        expect(calls.slice(beforeReturn)).toEqual([
          "GET /api/catalog",
          "POST /api/catalog/query",
        ])
        yield* play
          .expect(HtmlLocator.label("Project name"))
          .toHaveValue("Unsent project")
        yield* play.expect(button("Save project changes")).toBeDisabled()
        yield* play
          .expect(
            HtmlLocator.role("heading", { name: "Related to Saved effort" }),
          )
          .toExist()
      }).pipe(
        Effect.provide(
          Layer.mergeAll(api, dashboardHost(), TestGlobalEvents.layer),
        ),
      )
    }),
)

it.effect(
  "owns one active section poller and retains drafts and conflict blocks across browser activity",
  () =>
    Effect.gen(function* () {
      const reads: Array<string> = []
      const writes: Array<unknown> = []
      let readDown = false
      const api = transport((request, url) =>
        Effect.sync(() => {
          if (request.method === "POST") {
            if (request.body._tag === "Uint8Array")
              writes.push(
                JSON.parse(new TextDecoder().decode(request.body.body)),
              )
            return Response.json(
              { error: { reason: "conflict" } },
              { status: 409 },
            )
          }
          reads.push(url.pathname)
          if (url.pathname === "/api/host") return Response.json(hostStatus)
          if (url.pathname === "/api/activity")
            return Response.json(recentActivity)
          if (url.pathname === "/api/sentry") return Response.json(sentryPage)
          expect(url.pathname).toBe("/api/todos")
          if (readDown)
            return Response.json(
              { error: { reason: "storage" } },
              { status: 503 },
            )
          return Response.json(firstPage)
        }),
      )
      yield* Effect.gen(function* () {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const play = yield* HtmlPlay.make(App, {})
            expect(reads).toEqual([])
            yield* focus("focus")
            expect(reads).toEqual(["/api/todos"])
            yield* play.click(HtmlLocator.label(`Select ${firstTask.title}`))
            yield* play.click(button("Complete selected"))
            yield* advance("30 seconds")
            yield* play
              .expect(Locator.text("1 selected on this page"))
              .toExist()
            yield* play
              .expect(
                HtmlLocator.role("region", { name: "Confirm task change" }),
              )
              .toExist()
            yield* play.click(button("Keep unchanged"))
            yield* play.click(button(`Edit ${firstTask.title}`))
            yield* play.type(HtmlLocator.label("Title"), "Unsent draft")
            yield* advance("30 seconds")
            expect(reads).toHaveLength(3)
            yield* play
              .expect(HtmlLocator.label("Title"))
              .toHaveValue("Unsent draft")
            yield* focus("blur")
            yield* advance("2 minutes")
            expect(reads).toHaveLength(3)
            yield* play
              .expect(HtmlLocator.role("heading", { name: firstTask.title }))
              .toExist()
            yield* play
              .expect(Locator.text("Loading saved tasks…"))
              .toBeAbsent()
            yield* TestHost.setVisible(false)
            yield* TestHost.settle
            yield* focus("focus")
            yield* advance("1 minute")
            expect(reads).toHaveLength(3)
            yield* TestHost.setVisible(true)
            yield* TestHost.settle
            expect(reads).toHaveLength(4)
            yield* navigate("Host")
            expect(reads.at(-1)).toBe("/api/host")
            yield* advance("30 seconds")
            expect(reads.slice(4)).toEqual(["/api/host", "/api/host"])
            for (const { section, path } of [
              { section: "Activity", path: "/api/activity" },
              { section: "Sentry", path: "/api/sentry" },
            ] satisfies ReadonlyArray<{
              section: "Activity" | "Sentry"
              path: string
            }>) {
              const before = reads.length
              yield* navigate(section)
              yield* advance("30 seconds")
              expect(reads.slice(before)).toEqual([path, path])
            }
            yield* navigate("Tasks")
            expect(reads.at(-1)).toBe("/api/todos")
            yield* play
              .expect(HtmlLocator.label("Title"))
              .toHaveValue("Unsent draft")
            yield* play.click(button("Save changes"))
            expect(writes).toHaveLength(1)
            expect(writes[0]).toMatchObject({
              id: firstTask.id,
              title: "Unsent draft",
              expectedRevision: firstTask.revision,
            })
            const beforeBlocked = reads.length
            yield* advance("1 minute")
            yield* focus("blur")
            yield* focus("focus")
            expect(reads).toHaveLength(beforeBlocked)
            yield* play
              .expect(HtmlLocator.label("Title"))
              .toHaveValue("Unsent draft")
            yield* play.expect(button("Save changes")).toBeDisabled()
            readDown = true
            yield* play.click(button("Refresh & discard draft"))
            const afterFailedReconcile = reads.length
            readDown = false
            yield* advance("1 minute")
            expect(reads).toHaveLength(afterFailedReconcile)
            yield* play.expect(button("Save changes")).toBeDisabled()
            yield* play.click(button("Refresh & discard draft"))
            yield* play.expect(HtmlLocator.label("Title")).toBeAbsent()
            yield* play.expect(button("New task")).toBeDisabled(false)
          }),
        )
        const disposed = reads.length
        yield* focus("blur")
        yield* focus("focus")
        yield* TestHost.setVisible(false)
        yield* TestHost.setVisible(true)
        yield* advance("2 minutes")
        expect(reads).toHaveLength(disposed)
        expect(writes).toHaveLength(1)
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            api,
            dashboardHost(),
            TestGlobalEvents.layer,
            Layer.succeed(InitialWindowFocus, () => false),
          ),
        ),
      )
    }),
)

it.effect(
  "keeps opened notes, paginated drafts and their original revisions during automatic refresh",
  () =>
    Effect.gen(function* () {
      const note = {
        id: "reference",
        title: "Reference",
        body: "Original body",
        project: null,
        state: "active",
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
      }
      let revision = 1
      let opened = 0
      const cursors: Array<string | null> = []
      const writes: Array<unknown> = []
      const api = transport((request, url) =>
        Effect.sync(() => {
          if (url.pathname === "/api/todos") return Response.json(firstPage)
          if (request.method === "POST") {
            if (request.body._tag === "Uint8Array")
              writes.push(
                JSON.parse(new TextDecoder().decode(request.body.body)),
              )
            return Response.json(
              { error: { reason: "conflict" } },
              { status: 409 },
            )
          }
          if (url.pathname === "/api/notes/get") {
            opened++
            return Response.json(note)
          }
          expect(url.pathname).toBe("/api/notes")
          const after = url.searchParams.get("after")
          cursors.push(after)
          const { body, ...metadata } = note
          return Response.json({
            notes: [{ ...metadata, revision, excerpt: body }],
            next: after === null ? "reference" : null,
          })
        }),
      )
      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, {})
        yield* navigate("Notes")
        yield* play.click(button("Next notes"))
        yield* play.click(button("Open note Reference"))
        revision = 2
        yield* advance("30 seconds")
        expect(opened).toBe(1)
        yield* play.expect(Locator.text("revision 1")).toExist()
        yield* play.click(button("Edit note"))
        yield* play.type(HtmlLocator.label("Markdown body"), "Unsent body")
        yield* navigate("Tasks")
        yield* advance("30 seconds")
        expect(cursors).toEqual([null, "reference", "reference"])
        yield* navigate("Notes")
        yield* play
          .expect(HtmlLocator.label("Markdown body"))
          .toHaveValue("Unsent body")
        yield* play.expect(Locator.text("page 2")).toExist()
        expect(opened).toBe(1)
        yield* play.click(button("Save note changes"))
        expect(writes).toEqual([
          {
            id: note.id,
            title: note.title,
            body: "Unsent body",
            project: null,
            expectedRevision: 1,
          },
        ])
        const blockedReads = cursors.length
        yield* focus("blur")
        yield* focus("focus")
        yield* advance("1 minute")
        expect(cursors).toHaveLength(blockedReads)
        yield* play
          .expect(HtmlLocator.label("Markdown body"))
          .toHaveValue("Unsent body")
        yield* play.expect(button("Save note changes")).toBeDisabled()
      }).pipe(
        Effect.provide(
          Layer.mergeAll(api, dashboardHost(), TestGlobalEvents.layer),
        ),
      )
    }),
)

it.effect(
  "does not overlap slow reads and lets a write finish after leaving its section",
  () =>
    Effect.gen(function* () {
      const slowRead = yield* Deferred.make<Response>()
      const slowWrite = yield* Deferred.make<Response>()
      let reads = 0
      let completedReads = 0
      let writes = 0
      let completedWrites = 0
      const api = transport((request, url) =>
        Effect.suspend(() => {
          if (request.method === "POST") {
            writes++
            return Deferred.await(slowWrite).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  completedWrites++
                }),
              ),
            )
          }
          if (url.pathname === "/api/host")
            return Effect.succeed(Response.json(hostStatus))
          reads++
          const read =
            reads === 2
              ? Deferred.await(slowRead)
              : Effect.succeed(Response.json(firstPage))
          return read.pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                completedReads++
              }),
            ),
          )
        }),
      )
      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, {})
        yield* play.click(button(`Edit ${firstTask.title}`))
        yield* play.type(HtmlLocator.label("Title"), "Still mine")
        yield* advance("30 seconds")
        expect(reads).toBe(2)
        yield* advance("5 seconds")
        expect(reads).toBe(2)
        yield* focus("blur")
        yield* focus("focus")
        expect(reads).toBe(2)
        yield* TestHost.setVisible(false)
        yield* TestHost.settle
        yield* TestHost.setVisible(true)
        yield* TestHost.settle
        expect(reads).toBe(2)
        yield* play.expect(HtmlLocator.label("Title")).toHaveValue("Still mine")
        yield* focus("blur")
        yield* Deferred.succeed(slowRead, Response.json(firstPage))
        yield* TestHost.settle
        expect(completedReads).toBe(2)
        yield* advance("30 seconds")
        expect(reads).toBe(2)
        yield* focus("focus")
        expect(reads).toBe(3)
        yield* play.click(button("Save changes"))
        expect(writes).toBe(1)
        yield* focus("blur")
        yield* navigate("Host")
        yield* advance("5 seconds")
        expect(completedWrites).toBe(0)
        expect(reads).toBe(3)
        yield* Deferred.succeed(slowWrite, Response.json(firstTask))
        yield* TestHost.settle
        expect(completedWrites).toBe(1)
        expect(reads).toBe(3)
        yield* focus("focus")
        yield* navigate("Tasks")
        expect(reads).toBe(4)
        expect(writes).toBe(1)
        yield* play.expect(HtmlLocator.label("Title")).toBeAbsent()
        yield* play
          .expect(HtmlLocator.role("heading", { name: firstTask.title }))
          .toExist()
      }).pipe(
        Effect.provide(
          Layer.mergeAll(api, dashboardHost(), TestGlobalEvents.layer),
        ),
      )
    }),
)
