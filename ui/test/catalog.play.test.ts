import { Project, Snapshot, type Node } from "#domain/catalog"
import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing"
import { Locator, TestHost } from "@effect/ui/testing"
import { expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { CatalogPanel } from "../src/catalog/panel.ts"

const project = Project.make({
  id: "effort",
  name: "Catalog effort",
  description: "A named effort",
  state: "active",
  createdAt: 1,
  updatedAt: 1,
})
const initial = Snapshot.make({
  revision: 7,
  projects: [project],
  tags: [{ id: "focus", name: "focus", createdAt: 1 }],
  memberships: [{ projectId: "effort", entity: { kind: "task", id: "build" } }],
  tagAssignments: [],
  relationships: [
    {
      kind: "relates_to",
      from: { kind: "project", id: "effort" },
      to: { kind: "task", id: "build" },
    },
  ],
  legacyMappings: [],
})
const nodes: ReadonlyArray<Node> = [
  {
    entity: { kind: "project", id: "effort" },
    title: "Catalog effort",
    excerpt: "A named effort",
    state: "active",
    legacyProject: null,
    projectIds: [],
    tagIds: [],
    revision: 7,
  },
  {
    entity: { kind: "note", id: "reference" },
    title: "Reference",
    excerpt: "<button>Injected</button>",
    state: "active",
    legacyProject: "old-label",
    projectIds: [],
    tagIds: ["focus"],
    revision: 1,
  },
  {
    entity: { kind: "task", id: "build" },
    title: "Build",
    excerpt: "Implement the interface",
    state: "todo",
    legacyProject: "old-label",
    projectIds: ["effort"],
    tagIds: [],
    revision: 1,
  },
]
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
const bodyOf = (request: HttpClientRequest.HttpClientRequest): unknown =>
  request.body._tag === "Uint8Array"
    ? JSON.parse(new TextDecoder().decode(request.body.body))
    : null

it.effect(
  "browses mixed records, sends distinct structured and legacy filters, pages and inspects typed edges without rendering HTML",
  () =>
    Effect.gen(function* () {
      const queries: unknown[] = []
      const api = transport((request, url) => {
        if (request.method === "GET") return Response.json(initial)
        if (url.pathname === "/api/catalog/query") {
          queries.push(bodyOf(request))
          return Response.json({ revision: 7, nodes, next: "task:build" })
        }
        expect(url.pathname).toBe("/api/catalog/neighborhood")
        expect(bodyOf(request)).toEqual({
          root: { kind: "project", id: "effort" },
          depth: 1,
          limit: 100,
        })
        return Response.json({
          revision: 7,
          nodes: [nodes[0], nodes[2]],
          relationships: initial.relationships,
          memberships: initial.memberships,
          truncated: true,
        })
      })
      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(CatalogPanel, {})
        yield* play
          .expect(HtmlLocator.role("button", { name: "New project" }))
          .toBeDisabled(false)
        yield* play
          .expect(HtmlLocator.role("button", { name: "Injected" }))
          .toBeAbsent()
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Reference" }))
          .toExist()
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Build" }))
          .toExist()
        yield* play.type(HtmlLocator.label("Search catalog"), "build")
        yield* play.change(HtmlLocator.label("Structured project"), "effort")
        yield* play.change(HtmlLocator.label("Tag"), "focus")
        yield* play.type(HtmlLocator.label("Legacy project label"), "old-label")
        yield* play.click(
          HtmlLocator.role("button", { name: "Apply catalog filters" }),
        )
        yield* play
          .expect(HtmlLocator.role("button", { name: "Next catalog page" }))
          .toBeDisabled(false)
        yield* play.click(
          HtmlLocator.role("button", { name: "Next catalog page" }),
        )
        yield* play
          .expect(HtmlLocator.role("button", { name: "First catalog page" }))
          .toBeDisabled(false)
        yield* play.click(
          HtmlLocator.role("button", { name: "Inspect project:effort" }),
        )
        yield* play
          .expect(HtmlLocator.role("region", { name: "Related neighborhood" }))
          .toExist()
        yield* play
          .expect(Locator.text("Catalog effort relates_to Build"))
          .toExist()
        yield* play
          .expect(Locator.text("Build belongs to Catalog effort"))
          .toExist()
        yield* play
          .expect(Locator.text("Some connections are omitted."))
          .toExist()
        expect(queries).toEqual([
          { limit: 50, state: "active" },
          {
            limit: 50,
            state: "active",
            query: "build",
            projectId: "effort",
            tagIds: ["focus"],
            legacyProject: "old-label",
          },
          {
            limit: 50,
            state: "active",
            query: "build",
            projectId: "effort",
            tagIds: ["focus"],
            legacyProject: "old-label",
            after: "task:build",
          },
        ])
      }).pipe(Effect.provide(Layer.mergeAll(api, TestHost.layer())))
    }),
)

it.effect(
  "creates and edits projects, archives and restores, creates tags and reports a revision-matched no-op",
  () =>
    Effect.gen(function* () {
      let snapshot = initial
      const writes: Array<{ path: string; body: unknown }> = []
      const api = transport((request, url) => {
        if (request.method === "GET") return Response.json(snapshot)
        if (url.pathname === "/api/catalog/query")
          return Response.json({
            revision: snapshot.revision,
            nodes,
            next: null,
          })
        if (url.pathname === "/api/catalog/neighborhood")
          return Response.json({
            revision: snapshot.revision,
            nodes,
            relationships: [],
            memberships: [],
            truncated: false,
          })
        writes.push({ path: url.pathname, body: bodyOf(request) })
        if (url.pathname === "/api/catalog/project-archive")
          snapshot = {
            ...snapshot,
            revision: snapshot.revision + 1,
            projects: [{ ...project, state: "archived" }],
          }
        else if (url.pathname === "/api/catalog/project-restore")
          snapshot = {
            ...snapshot,
            revision: snapshot.revision + 1,
            projects: [project],
          }
        else if (url.pathname !== "/api/catalog/tag-create")
          snapshot = { ...snapshot, revision: snapshot.revision + 1 }
        return Response.json(snapshot)
      })
      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(CatalogPanel, {})
        const ready = () =>
          play
            .expect(HtmlLocator.role("button", { name: "New project" }))
            .toBeDisabled(false)
        const inspect = () =>
          Effect.gen(function* () {
            yield* ready()
            yield* play.click(
              HtmlLocator.role("button", { name: "Inspect project:effort" }),
            )
            yield* play
              .expect(HtmlLocator.role("button", { name: "Edit project" }))
              .toBeDisabled(false)
          })
        yield* ready()
        yield* play.click(HtmlLocator.role("button", { name: "New project" }))
        yield* play.type(HtmlLocator.label("Project ID"), "new-effort")
        yield* play.type(HtmlLocator.label("Project name"), "New effort")
        yield* play.type(
          HtmlLocator.label("Project description"),
          "Description",
        )
        yield* play.click(
          HtmlLocator.role("button", { name: "Create project" }),
        )
        yield* inspect()
        yield* play.click(HtmlLocator.role("button", { name: "Edit project" }))
        yield* play.expect(HtmlLocator.label("Project ID")).toBeDisabled(true)
        yield* play.type(HtmlLocator.label("Project name"), "Edited effort")
        yield* play.click(
          HtmlLocator.role("button", { name: "Save project changes" }),
        )
        yield* inspect()
        yield* play.click(
          HtmlLocator.role("button", { name: "Archive project" }),
        )
        yield* inspect()
        yield* play.click(
          HtmlLocator.role("button", { name: "Restore project" }),
        )
        yield* ready()
        yield* play.type(HtmlLocator.label("Tag ID"), "focus")
        yield* play.type(HtmlLocator.label("Tag name"), "focus")
        yield* play.click(HtmlLocator.role("button", { name: "Create tag" }))
        yield* play.expect(Locator.text("No change needed.")).toExist()
        expect(writes).toEqual([
          {
            path: "/api/catalog/project-create",
            body: {
              expectedRevision: 7,
              id: "new-effort",
              name: "New effort",
              description: "Description",
            },
          },
          {
            path: "/api/catalog/project-edit",
            body: {
              expectedRevision: 8,
              id: "effort",
              name: "Edited effort",
              description: "A named effort",
            },
          },
          {
            path: "/api/catalog/project-archive",
            body: { expectedRevision: 9, id: "effort" },
          },
          {
            path: "/api/catalog/project-restore",
            body: { expectedRevision: 10, id: "effort" },
          },
          {
            path: "/api/catalog/tag-create",
            body: { expectedRevision: 11, id: "focus", name: "focus" },
          },
        ])
      }).pipe(Effect.provide(Layer.mergeAll(api, TestHost.layer())))
    }),
)

it.effect(
  "preserves conflicting drafts and blocks writes until a successful refresh without blind retries",
  () =>
    Effect.gen(function* () {
      let readFails = false
      let writes = 0
      const api = transport((request, url) => {
        if (request.method === "GET") {
          if (readFails)
            return Response.json(
              { error: { reason: "storage" } },
              { status: 503 },
            )
          return Response.json(initial)
        }
        if (url.pathname === "/api/catalog/query")
          return Response.json({ revision: 7, nodes, next: null })
        writes++
        return Response.json({ error: { reason: "conflict" } }, { status: 409 })
      })
      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(CatalogPanel, {})
        yield* play
          .expect(HtmlLocator.role("button", { name: "New project" }))
          .toBeDisabled(false)
        yield* play.click(HtmlLocator.role("button", { name: "New project" }))
        yield* play.type(HtmlLocator.label("Project ID"), "draft")
        yield* play.type(HtmlLocator.label("Project name"), "Preserved draft")
        yield* play.click(
          HtmlLocator.role("button", { name: "Create project" }),
        )
        yield* play
          .expect(HtmlLocator.label("Project name"))
          .toHaveValue("Preserved draft")
        yield* play
          .expect(HtmlLocator.role("button", { name: "Create project" }))
          .toBeDisabled(true)
        yield* play.type(HtmlLocator.label("Search catalog"), "reference")
        yield* play.click(
          HtmlLocator.role("button", { name: "Apply catalog filters" }),
        )
        yield* play
          .expect(HtmlLocator.role("button", { name: "Apply catalog filters" }))
          .toBeDisabled(false)
        yield* play
          .expect(HtmlLocator.role("button", { name: "Create project" }))
          .toBeDisabled(true)
        readFails = true
        yield* play.click(
          HtmlLocator.role("button", {
            name: "Refresh catalog",
          }),
        )
        yield* play.expect(Locator.text("Storage could not confirm")).toExist()
        yield* play
          .expect(HtmlLocator.label("Project name"))
          .toHaveValue("Preserved draft")
        yield* play
          .expect(HtmlLocator.role("button", { name: "New project" }))
          .toBeDisabled(true)
        readFails = false
        yield* play.click(
          HtmlLocator.role("button", {
            name: "Refresh catalog",
          }),
        )
        yield* play
          .expect(HtmlLocator.role("button", { name: "Create project" }))
          .toBeDisabled(false)
        yield* play
          .expect(HtmlLocator.label("Project name"))
          .toHaveValue("Preserved draft")
        expect(writes).toBe(1)
      }).pipe(Effect.provide(Layer.mergeAll(api, TestHost.layer())))
    }),
)

it.effect(
  "manages explicit memberships, tags and cross-kind relationships with current catalog revisions",
  () =>
    Effect.gen(function* () {
      let snapshot = Snapshot.make({
        ...initial,
        memberships: [],
        relationships: [],
      })
      const writes: Array<{ path: string; body: unknown }> = []
      const membership = initial.memberships[0]
      const relationship = initial.relationships[0]
      if (membership === undefined || relationship === undefined)
        return yield* Effect.die("Missing fixture")
      const assignment = { tagId: "focus", entity: membership.entity }
      const api = transport((request, url) => {
        if (request.method === "GET") return Response.json(snapshot)
        if (url.pathname === "/api/catalog/query")
          return Response.json({
            revision: snapshot.revision,
            nodes,
            next: null,
          })
        if (url.pathname === "/api/catalog/neighborhood")
          return Response.json({
            revision: snapshot.revision,
            nodes,
            relationships: snapshot.relationships,
            memberships: snapshot.memberships,
            truncated: false,
          })
        writes.push({ path: url.pathname, body: bodyOf(request) })
        snapshot = { ...snapshot, revision: snapshot.revision + 1 }
        switch (url.pathname) {
          case "/api/catalog/project-attach":
            snapshot = { ...snapshot, memberships: [membership] }
            break
          case "/api/catalog/project-detach":
            snapshot = { ...snapshot, memberships: [] }
            break
          case "/api/catalog/tag-attach":
            snapshot = { ...snapshot, tagAssignments: [assignment] }
            break
          case "/api/catalog/tag-detach":
            snapshot = { ...snapshot, tagAssignments: [] }
            break
          case "/api/catalog/relationship-attach":
            snapshot = { ...snapshot, relationships: [relationship] }
            break
          case "/api/catalog/relationship-detach":
            snapshot = { ...snapshot, relationships: [] }
            break
        }
        return Response.json(snapshot)
      })
      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(CatalogPanel, {})
        const inspect = () =>
          Effect.gen(function* () {
            yield* play
              .expect(HtmlLocator.role("button", { name: "New project" }))
              .toBeDisabled(false)
            yield* play.click(
              HtmlLocator.role("button", { name: "Inspect task:build" }),
            )
            yield* play
              .expect(HtmlLocator.label("Target ID"))
              .toBeDisabled(false)
          })
        yield* inspect()
        yield* play.change(HtmlLocator.label("Membership project"), "effort")
        yield* play.click(
          HtmlLocator.role("button", { name: "Add membership" }),
        )
        yield* inspect()
        yield* play.click(
          HtmlLocator.role("button", { name: "Remove membership effort" }),
        )
        yield* inspect()
        yield* play.change(HtmlLocator.label("Assignment tag"), "focus")
        yield* play.click(HtmlLocator.role("button", { name: "Assign tag" }))
        yield* inspect()
        yield* play.click(
          HtmlLocator.role("button", { name: "Remove tag focus" }),
        )
        yield* inspect()
        yield* play.change(HtmlLocator.label("Target kind"), "project")
        yield* play.type(HtmlLocator.label("Target ID"), "effort")
        yield* play.change(HtmlLocator.label("Relationship kind"), "implements")
        yield* play
          .expect(HtmlLocator.role("button", { name: "Add relationship" }))
          .toBeDisabled(true)
        yield* play.change(HtmlLocator.label("Relationship kind"), "relates_to")
        yield* play.click(
          HtmlLocator.role("button", { name: "Add relationship" }),
        )
        yield* inspect()
        yield* play.click(
          HtmlLocator.role("button", {
            name: "Remove relates_to project:effort to task:build",
          }),
        )
        yield* play
          .expect(HtmlLocator.role("button", { name: "New project" }))
          .toBeDisabled(false)
        expect(writes).toEqual([
          {
            path: "/api/catalog/project-attach",
            body: { expectedRevision: 7, ...membership },
          },
          {
            path: "/api/catalog/project-detach",
            body: { expectedRevision: 8, ...membership },
          },
          {
            path: "/api/catalog/tag-attach",
            body: { expectedRevision: 9, ...assignment },
          },
          {
            path: "/api/catalog/tag-detach",
            body: { expectedRevision: 10, ...assignment },
          },
          {
            path: "/api/catalog/relationship-attach",
            body: {
              expectedRevision: 11,
              kind: "relates_to",
              from: { kind: "task", id: "build" },
              to: { kind: "project", id: "effort" },
            },
          },
          {
            path: "/api/catalog/relationship-detach",
            body: { expectedRevision: 12, ...relationship },
          },
        ])
      }).pipe(Effect.provide(Layer.mergeAll(api, TestHost.layer())))
    }),
)
