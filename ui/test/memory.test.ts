import type { MemorySnapshot } from "#domain/memory"
import { Note } from "#domain/note"
import { Router } from "@effect/ui"
import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing"
import { Locator, TestHost } from "@effect/ui/testing"
import { expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { App } from "../src/app.ts"
import { MemoryPanel } from "../src/memory/panel.ts"
import { NotesPanel } from "../src/notes/panel.ts"
import { firstPage } from "./fixtures.ts"
import { dashboardHost, navigate } from "./navigation.ts"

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

const readJsonBody = (request: HttpClientRequest.HttpClientRequest): unknown =>
  request.body._tag === "Uint8Array"
    ? JSON.parse(new TextDecoder().decode(request.body.body))
    : null

const sampleSnapshot = (
  overrides: Partial<MemorySnapshot> = {},
): MemorySnapshot => ({
  bank: "primary",
  now: 1735128000000,
  syncedAt: 1735127990000,
  freshness: "fresh",
  health: {
    ready: true,
    version: "0.4.2",
    queued: 0,
    failedChunks: 0,
    failedRefreshes: 0,
    attention: [],
    llmRetrying: [],
    llmConfigured: true,
    purgeState: "unchecked",
    lastSweepAt: "2026-12-25T10:00:00Z",
    lastBackupAt: "2026-12-25T09:00:00Z",
  },
  counts: {
    live: 2,
    ended: 1,
    retracted: 1,
    superseded: 0,
    forgetting: 0,
    kept: 1,
    turns: 14,
    documents: 2,
  },
  models: [
    {
      id: "user-profile",
      name: "User profile",
      question: "What are the user's durable preferences and habits?",
      entity: null,
      enabled: true,
      answer: "## Working style\n\nPrefers **Effect v4** and concise PRs.",
      cites: ["mem-1", "mem-2"],
      lastRefreshedAt: "2026-12-25T10:00:00Z",
      lastError: null,
      lastErrorAt: null,
    },
    {
      id: "model-chad",
      name: "Chad architecture",
      question: "How is Chad structured?",
      entity: "chad",
      enabled: true,
      answer: "Chad uses Bun, Effect v4, and `@effect/ui`.",
      cites: ["mem-1"],
      lastRefreshedAt: "2026-12-25T08:00:00Z",
      lastError: null,
      lastErrorAt: null,
    },
  ],
  memories: [
    {
      id: "mem-1",
      sentence: "Chad dashboard uses Effect v4 and URL-backed routes.",
      kind: "fact",
      phase: "active",
      status: "live",
      significance: {
        extracted: "high",
        owner: "kept",
        effective: "kept",
        value: 0.95,
      },
      observedAt: "2026-12-24T12:00:00Z",
      createdAt: "2026-12-24T12:00:00Z",
      source: "note:arch-guide",
      sourceKind: "document",
      documentId: "doc-1",
      sessionId: null,
      supersededBy: null,
      endedBy: null,
      strength: 0.9,
      recallable: true,
      project: "chad",
      sourceNoteId: "arch-guide",
      sourceNoteTitle: "Architecture Guide",
    },
    {
      id: "mem-2",
      sentence: "Deploy Asphodel memory sync after weekly review.",
      kind: "task",
      phase: "active",
      status: "live",
      significance: {
        extracted: "medium",
        owner: null,
        effective: "medium",
        value: 0.6,
      },
      observedAt: "2026-12-25T09:30:00Z",
      createdAt: "2026-12-25T09:30:00Z",
      source: "turn:abc",
      sourceKind: "turn",
      documentId: null,
      sessionId: "sess-1",
      supersededBy: null,
      endedBy: null,
      strength: 0.7,
      recallable: true,
      project: "asphodel",
      sourceNoteId: null,
      sourceNoteTitle: null,
    },
    {
      id: "mem-3",
      sentence: "Migrated older router to AppRoute union.",
      kind: "event",
      phase: "completed",
      status: "ended",
      significance: {
        extracted: "medium",
        owner: null,
        effective: "medium",
        value: 0.5,
      },
      observedAt: "2026-12-20T12:00:00Z",
      createdAt: "2026-12-20T12:00:00Z",
      source: "turn:old",
      sourceKind: "turn",
      documentId: null,
      sessionId: "sess-0",
      supersededBy: null,
      endedBy: "mem-1",
      strength: 0.4,
      recallable: false,
      project: "chad",
      sourceNoteId: null,
      sourceNoteTitle: null,
    },
    {
      id: "mem-4",
      sentence: "Legacy token assumption that was retracted.",
      kind: "state",
      phase: "retracted",
      status: "retracted",
      significance: {
        extracted: "low",
        owner: null,
        effective: "low",
        value: 0.2,
      },
      observedAt: "2026-12-18T12:00:00Z",
      createdAt: "2026-12-18T12:00:00Z",
      source: "turn:retracted",
      sourceKind: "turn",
      documentId: null,
      sessionId: "sess-0",
      supersededBy: null,
      endedBy: null,
      strength: 0.1,
      recallable: false,
      project: null,
      sourceNoteId: null,
      sourceNoteTitle: null,
    },
  ],
  syncedNotes: [
    {
      noteId: "arch-guide",
      documentId: "doc-1",
      chunks: 2,
      queued: 0,
      failed: 0,
      memories: 3,
      syncedAt: "2026-12-24T12:00:00Z",
      pending: null,
    },
  ],
  knownProjects: ["asphodel", "chad"],
  pendingCommands: [],
  recentResults: [],
  ...overrides,
})

it.effect(
  "renders not_configured, health warnings, collapsible profile card, filters, and URL-backed links",
  () =>
    Effect.gen(function* () {
      let configured = false
      const api = transport((request, url) => {
        expect(request.method).toBe("GET")
        if (url.pathname === "/api/todos") {
          return Response.json(firstPage)
        }
        expect(url.pathname).toBe("/api/memory")
        if (!configured) {
          return Response.json(
            { error: { reason: "not_configured" } },
            { status: 503 },
          )
        }
        return Response.json(
          sampleSnapshot({
            freshness: "stale",
            health: {
              ...sampleSnapshot().health,
              queued: 2,
              failedChunks: 1,
              attention: ["Backup older than 24h"],
            },
          }),
        )
      })

      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, {})
        const router = yield* Router.Router

        yield* navigate("Memory")
        expect(router.location().url).toBe("/memory")
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Not configured" }))
          .toExist()
        yield* play
          .expect(HtmlLocator.role("button", { name: "Add memory" }))
          .toBeDisabled()

        configured = true
        yield* play.click(
          HtmlLocator.role("button", { name: "Refresh memory" }),
        )

        yield* play.expect(Locator.text("Memory attention required")).toExist()
        yield* play.expect(Locator.text("Backup older than 24h")).toExist()
        yield* play.expect(Locator.text("2 queued")).toExist()

        yield* play
          .expect(HtmlLocator.role("heading", { name: "Working style" }))
          .toExist()
        yield* play.click(HtmlLocator.role("button", { name: /User profile/ }))
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Working style" }))
          .toBeAbsent()

        yield* play.click(
          HtmlLocator.role("button", { name: /Chad architecture/ }),
        )
        yield* play
          .expect(Locator.text("Chad uses Bun, Effect v4, and"))
          .toExist()

        yield* play
          .expect(
            Locator.text(
              "Chad dashboard uses Effect v4 and URL-backed routes.",
            ),
          )
          .toExist()
        yield* play
          .expect(
            HtmlLocator.role("link", { name: "Note: Architecture Guide" }),
          )
          .toExist()

        yield* play.click(HtmlLocator.role("button", { name: "chad" }))
        expect(router.location().url).toBe("/memory?project=chad")
        yield* play
          .expect(
            Locator.text("Deploy Asphodel memory sync after weekly review."),
          )
          .toBeAbsent()
        yield* play
          .expect(HtmlLocator.role("link", { name: "Tasks for chad" }))
          .toExist()

        yield* play.click(HtmlLocator.role("button", { name: "Ended (1)" }))
        expect(router.location().url).toContain("status=ended")
        yield* play
          .expect(Locator.text("Migrated older router to AppRoute union."))
          .toExist()

        yield* play.click(HtmlLocator.role("button", { name: "Clear" }))
        expect(router.location().url).toBe("/memory")
        yield* play
          .expect(
            Locator.text("Deploy Asphodel memory sync after weekly review."),
          )
          .toExist()

        yield* play.type(HtmlLocator.label("Search memories"), "weekly review")
        yield* TestClock.adjust("200 millis").pipe(
          Effect.andThen(TestHost.settle),
        )
        expect(
          new URL(router.location().url, "http://127.0.0.1").searchParams.get(
            "q",
          ),
        ).toBe("weekly review")
        yield* play
          .expect(
            Locator.text(
              "Chad dashboard uses Effect v4 and URL-backed routes.",
            ),
          )
          .toBeAbsent()
      }).pipe(Effect.provide(Layer.mergeAll(api, dashboardHost())))
    }),
)

it.effect(
  "submits manual add memory, polls pending commands, and runs actions with retract/forget confirmations",
  () =>
    Effect.gen(function* () {
      let gets = 0
      let pending = false
      const posts: Array<{ path: string; body: unknown }> = []
      const api = transport((request, url) => {
        if (request.method === "GET") {
          expect(url.pathname).toBe("/api/memory")
          gets++
          const snapshot = sampleSnapshot({
            pendingCommands: pending
              ? [
                  {
                    id: "cmd-1",
                    kind: "add",
                    targetId: null,
                    createdAt: 1735128000000,
                  },
                ]
              : [],
          })
          return Response.json(snapshot)
        }
        posts.push({ path: url.pathname, body: readJsonBody(request) })
        if (url.pathname === "/api/memory/add") {
          pending = true
          return Response.json(
            { commandId: "cmd-1", status: "queued" },
            { status: 202 },
          )
        }
        expect(url.pathname).toBe("/api/memory/action")
        return Response.json(
          { commandId: "cmd-2", status: "applied" },
          { status: 202 },
        )
      })

      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(MemoryPanel, {})
        yield* play
          .expect(HtmlLocator.role("button", { name: "Add memory" }))
          .toBeDisabled(false)
        yield* play.click(HtmlLocator.role("button", { name: "Add memory" }))
        yield* play.type(
          HtmlLocator.label("Memory text"),
          "Use Bun for workspace scripts.",
        )
        yield* play.type(HtmlLocator.label("Memory project"), "chad")
        yield* play.type(HtmlLocator.label("Reference date"), "2026-12-25")
        yield* play.click(HtmlLocator.role("button", { name: "Save memory" }))

        yield* play
          .expect(Locator.text("Memory queued for extraction. Refreshing…"))
          .toExist()
        expect(posts[0]).toEqual({
          path: "/api/memory/add",
          body: {
            text: "Use Bun for workspace scripts.",
            project: "chad",
            referenceDate: "2026-12-25",
          },
        })
        const getsBeforePoll = gets
        pending = false
        yield* TestClock.adjust("2 seconds").pipe(
          Effect.andThen(TestHost.settle),
        )
        expect(gets).toBeGreaterThan(getsBeforePoll)

        yield* play.click(
          Locator.inside(
            HtmlLocator.role("group", { name: "Actions for memory mem-2" }),
            HtmlLocator.role("button", { name: "Keep" }),
          ),
        )
        expect(posts.at(-1)).toEqual({
          path: "/api/memory/action",
          body: { memoryId: "mem-2", action: "keep" },
        })

        yield* play.click(
          Locator.inside(
            HtmlLocator.role("group", { name: "Actions for memory mem-1" }),
            HtmlLocator.role("button", { name: "Unkeep" }),
          ),
        )
        expect(posts.at(-1)).toEqual({
          path: "/api/memory/action",
          body: { memoryId: "mem-1", action: "unkeep" },
        })

        const countBeforeRetract = posts.length
        yield* play.click(
          Locator.inside(
            HtmlLocator.role("group", { name: "Actions for memory mem-1" }),
            HtmlLocator.role("button", { name: "Retract" }),
          ),
        )
        expect(posts).toHaveLength(countBeforeRetract)
        yield* play
          .expect(
            HtmlLocator.role("region", { name: "Confirm retract memory" }),
          )
          .toExist()
        yield* play.click(
          HtmlLocator.role("button", { name: "Confirm retract" }),
        )
        expect(posts.at(-1)).toEqual({
          path: "/api/memory/action",
          body: { memoryId: "mem-1", action: "retract" },
        })

        const countBeforeForget = posts.length
        yield* play.click(
          Locator.inside(
            HtmlLocator.role("group", { name: "Actions for memory mem-2" }),
            HtmlLocator.role("button", { name: "Forget" }),
          ),
        )
        expect(posts).toHaveLength(countBeforeForget)
        yield* play
          .expect(
            HtmlLocator.role("alertdialog", {
              name: "Confirm permanent erasure",
            }),
          )
          .toExist()
        yield* play.click(
          HtmlLocator.role("button", { name: "Permanently forget" }),
        )
        expect(posts.at(-1)).toEqual({
          path: "/api/memory/action",
          body: { memoryId: "mem-2", action: "forget" },
        })
      }).pipe(Effect.provide(Layer.mergeAll(api, dashboardHost())))
    }),
)

it.effect(
  "surfaces opt-in Note-to-Memory sync and cross-tab project links without breaking when Memory is disabled",
  () =>
    Effect.gen(function* () {
      const activeSyncedNote = Note.make({
        id: "arch-guide",
        title: "Architecture Guide",
        body: "# Architecture\n\nDetails.",
        project: "chad",
        state: "active",
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
      })
      const activeUnsyncedNote = Note.make({
        id: "scratch-note",
        title: "Scratch Note",
        body: "Draft ideas.",
        project: "chad",
        state: "active",
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
      })
      const archivedNote = Note.make({
        id: "old-note",
        title: "Old Note",
        body: "Archived body.",
        project: "chad",
        state: "archived",
        revision: 2,
        createdAt: 1,
        updatedAt: 1,
      })
      const allNotes = [activeSyncedNote, activeUnsyncedNote, archivedNote]
      const posts: Array<{ path: string; body: unknown }> = []
      let memoryEnabled = true

      const api = transport((request, url) => {
        if (request.method === "POST") {
          posts.push({ path: url.pathname, body: readJsonBody(request) })
          return Response.json(
            { commandId: "cmd-note", status: "queued" },
            { status: 202 },
          )
        }
        if (url.pathname === "/api/memory") {
          if (!memoryEnabled) {
            return Response.json(
              { error: { reason: "not_configured" } },
              { status: 503 },
            )
          }
          return Response.json(sampleSnapshot())
        }
        if (url.pathname === "/api/notes/get") {
          const id = url.searchParams.get("id")
          const found = allNotes.find((note) => note.id === id)
          return Response.json(found ?? activeSyncedNote)
        }
        return Response.json({
          notes: allNotes.map(({ body, ...rest }) => ({
            ...rest,
            excerpt: body,
          })),
          next: null,
        })
      })

      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(NotesPanel, {})
        yield* play.expect(Locator.text("In memory")).toExist()

        yield* play.click(
          HtmlLocator.role("button", { name: "Open note Architecture Guide" }),
        )
        yield* play
          .expect(Locator.text("Synced to memory · 3 memories"))
          .toExist()
        yield* play
          .expect(HtmlLocator.role("link", { name: "Tasks for chad" }))
          .toExist()
        yield* play
          .expect(HtmlLocator.role("link", { name: "Memory for chad" }))
          .toExist()
        yield* play.click(HtmlLocator.role("button", { name: "Unsync memory" }))
        expect(posts.at(-1)).toEqual({
          path: "/api/memory/notes/unsync",
          body: { noteId: "arch-guide" },
        })

        yield* play.click(
          HtmlLocator.role("button", { name: "Open note Scratch Note" }),
        )
        yield* play.click(
          HtmlLocator.role("button", { name: "Sync to memory" }),
        )
        expect(posts.at(-1)).toEqual({
          path: "/api/memory/notes/sync",
          body: { noteId: "scratch-note" },
        })

        yield* play.click(
          HtmlLocator.role("button", { name: "Open note Old Note" }),
        )
        yield* play
          .expect(HtmlLocator.role("button", { name: "Sync to memory" }))
          .toBeDisabled()
      }).pipe(Effect.provide(Layer.mergeAll(api, dashboardHost())))

      memoryEnabled = false
      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(NotesPanel, {})
        yield* play.click(
          HtmlLocator.role("button", { name: "Open note Scratch Note" }),
        )
        yield* play
          .expect(HtmlLocator.role("button", { name: "Sync to memory" }))
          .toBeAbsent()
        yield* play.expect(HtmlLocator.role("alert")).toBeAbsent()
      }).pipe(Effect.provide(Layer.mergeAll(api, dashboardHost())))
    }),
)

it.effect(
  "renders project cross-links in Tasks active project filter bar",
  () =>
    Effect.gen(function* () {
      const api = transport((_request, url) => {
        if (url.pathname === "/api/todos") {
          return Response.json({ ...firstPage, next: null })
        }
        return Response.json(sampleSnapshot())
      })

      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, {})
        yield* play.click(
          Locator.inside(
            HtmlLocator.role("region", { name: "Waiting tasks" }),
            HtmlLocator.role("button", { name: "chad" }),
          ),
        )
        yield* play
          .expect(HtmlLocator.role("link", { name: "Notes for chad" }))
          .toExist()
        yield* play
          .expect(HtmlLocator.role("link", { name: "Memory for chad" }))
          .toExist()
      }).pipe(Effect.provide(Layer.mergeAll(api, dashboardHost())))
    }),
)
