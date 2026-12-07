import { Filters, Project, QueryInput, Snapshot } from "#domain/catalog"
import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing"
import { Locator, TestHost } from "@effect/ui/testing"
import { expect, it } from "@effect/vitest"
import { Effect, Layer, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { Catalog } from "../src/catalog/catalog.ts"
import { CatalogPanel } from "../src/catalog/panel.ts"
import {
  Query as BackendQuery,
  Snapshot as BackendSnapshot,
} from "../../src/plugins/todos/CatalogModel.ts"
import type * as Shared from "../../src/plugins/todos/CatalogModel.ts"

const project = Project.make({
  id: "effort",
  name: "Saved effort",
  description: "Saved description",
  state: "active",
  createdAt: 1,
  updatedAt: 1,
})
const initial = Snapshot.make({
  revision: 7,
  projects: [project],
  tags: [],
  memberships: [],
  tagAssignments: [],
  relationships: [],
  legacyMappings: [],
})
const bodyOf = (request: HttpClientRequest.HttpClientRequest): unknown =>
  request.body._tag === "Uint8Array"
    ? JSON.parse(new TextDecoder().decode(request.body.body))
    : null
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
const page = (snapshot: typeof Snapshot.Type) => ({
  revision: snapshot.revision,
  nodes: snapshot.projects.map((project) => ({
    entity: { kind: "project", id: project.id },
    title: project.name,
    excerpt: project.description,
    state: project.state,
    legacyProject: null,
    projectIds: [],
    tagIds: [],
    revision: snapshot.revision,
  })),
  next: "project:effort",
})

it.effect(
  "rejects invalid filters locally and recovers corrected filters after a read failure without reloading",
  () =>
    Effect.gen(function* () {
      const queries: Array<typeof QueryInput.Type> = []
      const api = transport((request) => {
        if (request.method === "GET") return Response.json(initial)
        const query = Schema.decodeUnknownSync(QueryInput)(bodyOf(request))
        queries.push(query)
        if (query.query === "fail")
          return Response.json(
            { error: { reason: "storage" } },
            { status: 503 },
          )
        return Response.json(page(initial))
      })
      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(CatalogPanel, {})
        const apply = HtmlLocator.role("button", {
          name: "Apply catalog filters",
        })
        yield* play.expect(apply).toBeDisabled(false)
        yield* play.type(HtmlLocator.label("Search catalog"), "x".repeat(201))
        yield* play.click(apply)
        yield* play
          .expect(Locator.text("Search must be at most 200 characters."))
          .toExist()
        expect(queries).toHaveLength(1)
        yield* play.type(HtmlLocator.label("Search catalog"), "valid")
        yield* play.type(HtmlLocator.label("Legacy project label"), "two words")
        yield* play.click(apply)
        yield* play.expect(Locator.text("without spaces.")).toExist()
        expect(queries).toHaveLength(1)
        yield* play.click(
          HtmlLocator.role("button", { name: "Reset catalog filters" }),
        )
        yield* play.expect(apply).toBeDisabled(false)
        yield* play.expect(HtmlLocator.label("Search catalog")).toHaveValue("")
        yield* play
          .expect(HtmlLocator.label("Legacy project label"))
          .toHaveValue("")
        yield* play.type(HtmlLocator.label("Legacy project label"), "old-label")
        yield* play.type(HtmlLocator.label("Search catalog"), "fail")
        yield* play.click(apply)
        yield* play.expect(Locator.text("Storage could not confirm")).toExist()
        yield* play
          .expect(HtmlLocator.label("Search catalog"))
          .toBeDisabled(false)
        yield* play.expect(apply).toBeDisabled(false)
        yield* play.type(HtmlLocator.label("Search catalog"), "corrected")
        yield* play.click(apply)
        yield* play
          .expect(HtmlLocator.role("button", { name: "New project" }))
          .toBeDisabled(false)
        expect(queries.map((query) => query.query)).toEqual([
          undefined,
          undefined,
          "fail",
          "corrected",
        ])
        expect(queries[3]?.legacyProject).toBe("old-label")
      }).pipe(Effect.provide(Layer.mergeAll(api, TestHost.layer())))
    }),
)

it.effect(
  "preserves unrelated drafts through saves and reads, and requires explicit reconciliation of a changed project",
  () =>
    Effect.gen(function* () {
      let snapshot = initial
      let rejectProject = true
      const writes: Array<{ path: string; body: unknown }> = []
      const api = transport((request, url) => {
        if (request.method === "GET") return Response.json(snapshot)
        if (url.pathname === "/api/catalog/query")
          return Response.json(page(snapshot))
        if (url.pathname === "/api/catalog/neighborhood")
          return Response.json({
            ...page(snapshot),
            relationships: [],
            memberships: [],
            truncated: false,
          })
        writes.push({ path: url.pathname, body: bodyOf(request) })
        if (url.pathname === "/api/catalog/tag-create") {
          snapshot = {
            ...snapshot,
            revision: 8,
            tags: [{ id: "focus", name: "focus", createdAt: 1 }],
          }
          return Response.json(snapshot)
        }
        if (rejectProject) {
          snapshot = Snapshot.make({
            ...snapshot,
            revision: 9,
            projects: [
              {
                ...project,
                name: "Changed elsewhere",
                description: "External description",
                updatedAt: 9,
              },
            ],
          })
          return Response.json(
            { error: { reason: "conflict" } },
            { status: 409 },
          )
        }
        snapshot = { ...snapshot, revision: 10 }
        return Response.json(snapshot)
      })
      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(CatalogPanel, {})
        yield* play
          .expect(HtmlLocator.role("button", { name: "New project" }))
          .toBeDisabled(false)
        yield* play.click(HtmlLocator.role("button", { name: "New project" }))
        yield* play.type(HtmlLocator.label("Project ID"), "draft")
        yield* play.type(
          HtmlLocator.label("Project name"),
          "Unsubmitted effort",
        )
        yield* play.type(HtmlLocator.label("Tag ID"), "focus")
        yield* play.type(HtmlLocator.label("Tag name"), "focus")
        yield* play.click(HtmlLocator.role("button", { name: "Create tag" }))
        yield* play.expect(HtmlLocator.label("Tag ID")).toHaveValue("")
        yield* play
          .expect(HtmlLocator.label("Project name"))
          .toHaveValue("Unsubmitted effort")
        yield* play.type(HtmlLocator.label("Tag name"), "Unsubmitted tag")
        yield* play.type(HtmlLocator.label("Search catalog"), "effort")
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
          HtmlLocator.role("button", { name: "Refresh catalog" }),
        )
        yield* play
          .expect(HtmlLocator.label("Project name"))
          .toBeDisabled(false)
        yield* play
          .expect(HtmlLocator.label("Project name"))
          .toHaveValue("Unsubmitted effort")
        yield* play
          .expect(HtmlLocator.label("Tag name"))
          .toHaveValue("Unsubmitted tag")
        yield* play.click(
          HtmlLocator.role("button", { name: "Discard project draft" }),
        )
        yield* play.click(
          HtmlLocator.role("button", { name: "Inspect project:effort" }),
        )
        yield* play
          .expect(HtmlLocator.role("button", { name: "Edit project" }))
          .toBeDisabled(false)
        yield* play.click(HtmlLocator.role("button", { name: "Edit project" }))
        yield* play.type(HtmlLocator.label("Project name"), "My edited effort")
        yield* play.click(
          HtmlLocator.role("button", { name: "Save project changes" }),
        )
        yield* play
          .expect(Locator.text("The catalog changed elsewhere."))
          .toExist()
        yield* play.click(
          HtmlLocator.role("button", { name: "Refresh catalog" }),
        )
        yield* play
          .expect(Locator.text("Current saved name: Changed elsewhere"))
          .toExist()
        yield* play
          .expect(HtmlLocator.label("Project name"))
          .toHaveValue("My edited effort")
        yield* play
          .expect(HtmlLocator.label("Tag name"))
          .toHaveValue("Unsubmitted tag")
        yield* play
          .expect(HtmlLocator.role("button", { name: "Save project changes" }))
          .toBeDisabled(true)
        expect(writes).toHaveLength(2)
        yield* play.click(
          HtmlLocator.role("button", {
            name: "Discard draft & load saved project",
          }),
        )
        yield* play
          .expect(HtmlLocator.label("Project name"))
          .toHaveValue("Changed elsewhere")
        yield* play
          .expect(HtmlLocator.role("button", { name: "Save project changes" }))
          .toBeDisabled(false)
        rejectProject = false
        yield* play.type(HtmlLocator.label("Project name"), "Reconciled effort")
        yield* play.click(
          HtmlLocator.role("button", { name: "Save project changes" }),
        )
        yield* play.expect(HtmlLocator.label("Project name")).toBeAbsent()
        yield* play
          .expect(HtmlLocator.label("Tag name"))
          .toHaveValue("Unsubmitted tag")
        expect(writes[2]).toEqual({
          path: "/api/catalog/project-edit",
          body: {
            expectedRevision: 9,
            id: "effort",
            name: "Reconciled effort",
            description: "External description",
          },
        })
      }).pipe(Effect.provide(Layer.mergeAll(api, TestHost.layer())))
    }),
)

it.effect(
  "rejects noncanonical tags, oversized snapshots and malformed cursors at the HTTP boundary",
  () =>
    Effect.gen(function* () {
      let response: unknown = initial
      const api = transport(() => Response.json(response))
      yield* Effect.gen(function* () {
        const catalog = yield* Catalog
        const tag = { id: "focus", name: "focus", createdAt: 1 }
        const entity: typeof Shared.Member.Type = {
          kind: "note",
          id: "reference",
        }
        const invalidSnapshots: ReadonlyArray<Shared.Snapshot> = [
          { ...initial, tags: [{ ...tag, name: " Not Canonical " }] },
          { ...initial, tags: [{ ...tag, name: "ｆｏｃｕｓ" }] },
          { ...initial, tags: [{ ...tag, name: "" }] },
          { ...initial, tags: [{ ...tag, name: "x".repeat(81) }] },
          { ...initial, projects: Array.from({ length: 501 }, () => project) },
          { ...initial, tags: Array.from({ length: 501 }, () => tag) },
          {
            ...initial,
            memberships: Array.from({ length: 5001 }, () => ({
              projectId: "effort",
              entity,
            })),
          },
          {
            ...initial,
            tagAssignments: Array.from({ length: 5001 }, () => ({
              tagId: "focus",
              entity,
            })),
          },
          {
            ...initial,
            relationships: Array.from({ length: 5001 }, () => ({
              kind: "relates_to",
              from: entity,
              to: { kind: "task", id: "build" },
            })),
          },
          {
            ...initial,
            legacyMappings: Array.from({ length: 501 }, () => ({
              label: "old",
              projectId: "effort",
            })),
          },
        ]
        for (const invalid of invalidSnapshots) {
          expect(BackendSnapshot.makeOption(invalid)._tag).toBe("None")
          response = invalid
          expect((yield* Effect.flip(catalog.get())).reason).toBe("unknown")
        }
        response = { ...page(initial), next: "not-a-cursor" }
        const filters = {
          query: "",
          projectId: "",
          tagId: "",
          legacyProject: "",
          state: "active",
          kind: "all",
        }
        const validFilters = Schema.decodeUnknownSync(Filters)(filters)
        expect(
          (yield* Effect.flip(catalog.query(validFilters, null))).reason,
        ).toBe("unknown")
        for (const input of [
          { limit: 0 },
          { limit: 101 },
          { limit: 50, query: "x".repeat(201) },
          { limit: 50, query: " untrimmed " },
          { limit: 50, legacyProject: "two words" },
          { limit: 50, projectId: "two words" },
          { limit: 50, after: "not-a-cursor" },
          { limit: 50, tagIds: Array.from({ length: 101 }, () => "focus") },
        ]) {
          expect(BackendQuery.makeOption(input)._tag).toBe("None")
          expect(Schema.decodeUnknownOption(QueryInput)(input)._tag).toBe(
            "None",
          )
        }
      }).pipe(Effect.provide(Catalog.layer), Effect.provide(api))
    }),
)
