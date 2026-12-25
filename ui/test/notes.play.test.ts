import { Note } from "#domain/note"
import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { App } from "../src/app.ts"
import { dashboardHost, navigate } from "./navigation.ts"
import { NotesPanel } from "../src/notes/panel.ts"

const reference = Note.make({
  id: "reference",
  title: "Reference",
  body: "# Durable notes",
  project: "chad",
  state: "active",
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
})
const summary = ({ body, ...metadata }: Note) => ({
  ...metadata,
  excerpt: body.slice(0, 240),
})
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
  "captures, reads the full body, edits, archives and restores with the displayed revisions",
  () =>
    Effect.gen(function* () {
      let saved: Note | null = null
      const writes: Array<{ path: string; body: unknown }> = []
      const api = transport((request, url) => {
        if (request.method === "GET") {
          if (url.pathname === "/api/notes/get") return Response.json(saved)
          return Response.json({
            notes:
              saved === null || saved.state === "archived"
                ? []
                : [summary(saved)],
            next: null,
          })
        }
        let body: unknown = null
        if (request.body._tag === "Uint8Array")
          body = JSON.parse(new TextDecoder().decode(request.body.body))
        writes.push({ path: url.pathname, body })
        if (url.pathname === "/api/notes/capture") {
          saved = Note.make({
            ...reference,
            body: "# Private\n<button>Injected</button>",
          })
        } else if (url.pathname === "/api/notes/edit") {
          saved = Note.make({
            ...reference,
            body: "Updated Markdown",
            revision: 2,
          })
        } else if (url.pathname === "/api/notes/archive") {
          saved = Note.make({
            ...reference,
            body: "Updated Markdown",
            state: "archived",
            revision: 3,
          })
        } else {
          expect(url.pathname).toBe("/api/notes/restore")
          saved = Note.make({
            ...reference,
            body: "Updated Markdown",
            revision: 4,
          })
        }
        return Response.json(saved)
      })
      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(NotesPanel, {})
        yield* play
          .expect(HtmlLocator.role("button", { name: "New note" }))
          .toBeDisabled(false)
        yield* play.click(HtmlLocator.role("button", { name: "New note" }))
        yield* play.type(HtmlLocator.label("Note ID"), "reference")
        yield* play.type(HtmlLocator.label("Note title"), "Reference")
        yield* play.type(
          HtmlLocator.label("Markdown body"),
          "# Private\n<button>Injected</button>",
        )
        yield* play.type(HtmlLocator.label("Note project"), "chad")
        yield* play.click(HtmlLocator.role("button", { name: "Capture note" }))
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Private" }))
          .toExist()
        yield* play
          .expect(HtmlLocator.role("button", { name: "Injected" }))
          .toBeAbsent()
        yield* play.click(HtmlLocator.role("button", { name: "Source" }))
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Markdown source" }))
          .toExist()
        yield* play.expect(Locator.text("# Private")).toExist()
        yield* play
          .expect(HtmlLocator.role("button", { name: "Injected" }))
          .toBeAbsent()
        yield* play.click(
          HtmlLocator.role("button", { name: "Open note Reference" }),
        )
        yield* play
          .expect(HtmlLocator.role("button", { name: "Edit note" }))
          .toBeDisabled(false)
        yield* play.click(HtmlLocator.role("button", { name: "Edit note" }))
        yield* play
          .expect(HtmlLocator.label("Markdown body"))
          .toHaveValue("# Private\n<button>Injected</button>")
        yield* play.type(HtmlLocator.label("Markdown body"), "Updated Markdown")
        yield* play.click(
          HtmlLocator.role("button", { name: "Save note changes" }),
        )
        yield* play
          .expect(HtmlLocator.role("button", { name: "Archive note" }))
          .toBeDisabled(false)
        yield* play.click(HtmlLocator.role("button", { name: "Archive note" }))
        yield* play
          .expect(HtmlLocator.role("button", { name: "Restore note" }))
          .toBeDisabled(false)
        yield* play.click(HtmlLocator.role("button", { name: "Restore note" }))
        yield* play
          .expect(HtmlLocator.role("button", { name: "Archive note" }))
          .toBeDisabled(false)
        yield* play.click(HtmlLocator.role("button", { name: "Close note" }))
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Markdown source" }))
          .toBeAbsent()
        expect(writes).toEqual([
          {
            path: "/api/notes/capture",
            body: {
              id: "reference",
              title: "Reference",
              body: "# Private\n<button>Injected</button>",
              project: "chad",
            },
          },
          {
            path: "/api/notes/edit",
            body: {
              id: "reference",
              title: "Reference",
              body: "Updated Markdown",
              project: "chad",
              expectedRevision: 1,
            },
          },
          {
            path: "/api/notes/archive",
            body: { id: "reference", expectedRevision: 2 },
          },
          {
            path: "/api/notes/restore",
            body: { id: "reference", expectedRevision: 3 },
          },
        ])
      }).pipe(Effect.provide(Layer.mergeAll(api, dashboardHost())))
    }),
)

it.effect(
  "preserves a conflicting draft, disables writes and never retries through a failed refresh",
  () =>
    Effect.gen(function* () {
      let unavailable = false
      let writes = 0
      const api = transport((request, url) => {
        if (request.method === "POST") {
          writes++
          return Response.json(
            { error: { reason: "conflict" } },
            { status: 409 },
          )
        }
        if (url.pathname === "/api/notes/get") return Response.json(reference)
        if (unavailable)
          return Response.json(
            { error: { reason: "storage" } },
            { status: 503 },
          )
        return Response.json({ notes: [summary(reference)], next: null })
      })
      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(NotesPanel, {})
        yield* play
          .expect(HtmlLocator.role("button", { name: "Open note Reference" }))
          .toBeDisabled(false)
        yield* play.click(
          HtmlLocator.role("button", { name: "Open note Reference" }),
        )
        yield* play
          .expect(HtmlLocator.role("button", { name: "Edit note" }))
          .toBeDisabled(false)
        yield* play.click(HtmlLocator.role("button", { name: "Edit note" }))
        yield* play.type(
          HtmlLocator.label("Markdown body"),
          "Keep my unsaved draft",
        )
        yield* play.click(
          HtmlLocator.role("button", { name: "Save note changes" }),
        )
        yield* play
          .expect(HtmlLocator.role("alert"))
          .toHaveText(/changed elsewhere/)
        yield* play
          .expect(HtmlLocator.label("Markdown body"))
          .toHaveValue("Keep my unsaved draft")
        yield* play
          .expect(HtmlLocator.role("button", { name: "Save note changes" }))
          .toBeDisabled()
        unavailable = true
        yield* play.click(
          HtmlLocator.role("button", { name: "Refresh notes & discard draft" }),
        )
        yield* play
          .expect(Locator.text("Any summaries below are stale"))
          .toExist()
        yield* play
          .expect(HtmlLocator.label("Markdown body"))
          .toHaveValue("Keep my unsaved draft")
        expect(writes).toBe(1)
        unavailable = false
        yield* play.click(
          HtmlLocator.role("button", { name: "Refresh notes & discard draft" }),
        )
        yield* play
          .expect(HtmlLocator.role("button", { name: "Refresh notes" }))
          .toExist()
        yield* play.expect(HtmlLocator.label("Markdown body")).toBeAbsent()
        yield* play.click(
          HtmlLocator.role("button", { name: "Open note Reference" }),
        )
        yield* play.expect(Locator.text("Durable notes")).toExist()
        expect(writes).toBe(1)
      }).pipe(Effect.provide(Layer.mergeAll(api, dashboardHost())))
    }),
)

it.effect(
  "opens Notes from the dashboard and preserves server-side search filters across cursor pages",
  () =>
    Effect.gen(function* () {
      const reads: Array<string> = []
      const later = Note.make({ ...reference, id: "z", title: "Later note" })
      const api = transport((request, url) => {
        expect(request.method).toBe("GET")
        if (url.pathname === "/api/todos")
          return Response.json({ tasks: [], next: null })
        if (url.pathname === "/api/memory")
          return Response.json(
            { error: { reason: "not_configured" } },
            { status: 503 },
          )
        expect(url.pathname).toBe("/api/notes")
        reads.push(url.search)
        if (url.searchParams.get("after") !== null) {
          return Response.json({ notes: [summary(later)], next: null })
        }
        return Response.json({ notes: [summary(reference)], next: "reference" })
      })
      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, {})
        yield* navigate("Notes")
        yield* play
          .expect(HtmlLocator.role("button", { name: "Open note Reference" }))
          .toExist()
        yield* play.type(HtmlLocator.label("Search notes"), "Durable")
        yield* play.type(HtmlLocator.label("Filter by project"), "chad")
        yield* play.click(
          Locator.inside(
            HtmlLocator.role("group", { name: "Note state" }),
            HtmlLocator.role("button", { name: "All" }),
          ),
        )
        yield* play.click(
          HtmlLocator.role("button", { name: "Apply note filters" }),
        )
        yield* play
          .expect(HtmlLocator.role("button", { name: "Next notes" }))
          .toBeDisabled(false)
        yield* play.click(HtmlLocator.role("button", { name: "Next notes" }))
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Later note" }))
          .toExist()
        yield* play
          .expect(HtmlLocator.role("button", { name: "Next notes" }))
          .toBeDisabled()
        const params = new URLSearchParams(reads[reads.length - 1])
        expect(params.get("query")).toBe("Durable")
        expect(params.get("project")).toBe("chad")
        expect(params.get("state")).toBe("all")
        expect(params.get("after")).toBe("reference")
        yield* play.click(
          HtmlLocator.role("button", { name: "Previous notes" }),
        )
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Reference" }))
          .toExist()
      }).pipe(Effect.provide(Layer.mergeAll(api, dashboardHost())))
    }),
)
