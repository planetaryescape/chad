import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effect, Layer, Redacted } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { KeyValueStore } from "effect/persistence"
import { expect, test } from "vitest"
import { endpoint, importSnapshot } from "../../scripts/import-oracle-todos.ts"
import { PluginContext } from "../../src/Plugin.ts"
import { start } from "../../src/plugins/todos/Http.ts"
import { Notes } from "../../src/plugins/todos/Notes.ts"
import { Catalog } from "../../src/plugins/todos/Catalog.ts"
import * as Todos from "../../src/plugins/todos/Todos.ts"

const token = Redacted.make("abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG")
const statuses: ReadonlyArray<typeof Todos.Status.Type> = [
  "todo",
  "in_progress",
  "waiting",
  "done",
  "cancelled",
]
const tasks = Array.from({ length: 49 }, (_, index) => ({
  id: `task-${String(index).padStart(2, "0")}`,
  title: `Original ${index}`,
  description:
    index === 48 ? "x".repeat(12438) : `Original description ${index}`,
  priority: index % 4,
  status: statuses[index % statuses.length] ?? "todo",
  revision: 3,
  createdAt: 1000,
  updatedAt: 2000,
  assignee: index % 2 === 0 ? null : "original-owner",
  sources: Array.from({ length: index === 48 ? 3 : 1 }, (_, source) => ({
    kind: "fixture",
    externalId: `source-${index}-${source}`,
    uri: null,
    excerpt: "e".repeat(236),
    attachmentIds: ["original-attachment"],
  })),
}))
const snapshot = {
  position: { sourceAuthorityGeneration: "original-generation" },
  snapshot: { source: { tasks, schedules: [], executions: [] } },
}
const context = Layer.effect(
  PluginContext,
  Effect.gen(function* () {
    return {
      name: "todos",
      owners: [],
      store: yield* KeyValueStore.KeyValueStore,
    }
  }),
).pipe(Layer.provide(KeyValueStore.layerMemory))

test("the HTTP importer prevalidates all tasks, resumes only unchanged captures, verifies provenance and refuses changed IDs", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const todos = yield* Todos.Todos
        for (const task of tasks.slice(0, 1)) {
          yield* todos.capture({
            id: task.id,
            title: task.title,
            description: task.description,
            priority: task.priority,
            project: null,
            sources: [
              ...task.sources,
              {
                kind: "oracle",
                externalId: task.id,
                uri: null,
                excerpt: JSON.stringify({
                  authorityGeneration: "original-generation",
                  revision: task.revision,
                  createdAt: task.createdAt,
                  updatedAt: task.updatedAt,
                  assignee: task.assignee,
                  archive: "oracle-task-snapshot-20261129.json",
                }),
                attachmentIds: [],
              },
            ],
          })
        }
        const unrelated = yield* todos.capture({
          id: "unrelated",
          title: "Do not change",
          description: "",
          priority: 0,
          project: "existing",
        })
        const address = yield* start({
          token,
          allowedHosts: ["127.0.0.1"],
          allowedOrigins: ["https://fixture.invalid"],
          port: 0,
        })
        if (address._tag === "UnixPathAddress") {
          return yield* Effect.die(new Error("Expected TCP fixture"))
        }
        const client = HttpClient.mapRequest(
          yield* HttpClient.HttpClient,
          (request) =>
            request.pipe(
              HttpClientRequest.setUrl(
                request.url.replace(
                  endpoint,
                  `http://127.0.0.1:${address.port}`,
                ),
              ),
              HttpClientRequest.setHeader("host", "127.0.0.1"),
            ),
        )
        yield* Effect.gen(function* () {
          const invalid = yield* importSnapshot(
            {
              ...snapshot,
              snapshot: {
                source: {
                  tasks: tasks.map((task, index) =>
                    index === 48
                      ? { ...task, description: "x".repeat(16001) }
                      : task,
                  ),
                },
              },
            },
            token,
          ).pipe(Effect.result)
          expect(invalid).toMatchObject({
            _tag: "Failure",
            failure: { stage: "snapshot" },
          })
          expect((yield* todos.list({ limit: 100 })).tasks).toHaveLength(2)
          const interrupted = yield* importSnapshot(snapshot, token).pipe(
            Effect.provideService(
              HttpClient.HttpClient,
              HttpClient.mapRequest(client, (request) =>
                HttpClientRequest.setUrl(
                  request,
                  request.url.replace(
                    "/api/todos/set-status",
                    "/missing-status-route",
                  ),
                ),
              ),
            ),
            Effect.result,
          )
          expect(interrupted).toMatchObject({
            _tag: "Failure",
            failure: { stage: "status", id: "task-01" },
          })
          const partial = yield* todos.list({ limit: 100 })
          expect(partial.tasks).toHaveLength(3)
          expect(
            partial.tasks.find((task) => task.id === "task-01"),
          ).toMatchObject({
            status: "todo",
            revision: 1,
          })
          expect(
            partial.tasks.find((task) => task.id === "task-02"),
          ).toBeUndefined()
          const imported = yield* importSnapshot(snapshot, token)
          expect(imported).toMatchObject({
            status: "verified",
            input: 49,
            verified: 49,
            created: 47,
            existing: 2,
            transitioned: 39,
          })
          const page = yield* todos.list({ limit: 100 })
          expect(page.tasks).toHaveLength(50)
          expect(page.tasks.find((task) => task.id === "unrelated")).toEqual(
            unrelated,
          )
          for (const original of tasks) {
            const saved = page.tasks.find((task) => task.id === original.id)
            expect(saved).toMatchObject({
              title: original.title,
              description: original.description,
              priority: original.priority,
              project: null,
              status: original.status,
              revision: original.status === "todo" ? 1 : 2,
            })
            expect(saved?.sources.slice(0, -1)).toEqual(original.sources)
            expect(saved?.sources.at(-1)?.excerpt).toBe(
              JSON.stringify({
                authorityGeneration: "original-generation",
                revision: original.revision,
                createdAt: original.createdAt,
                updatedAt: original.updatedAt,
                assignee: original.assignee,
                archive: "oracle-task-snapshot-20261129.json",
              }),
            )
          }
          expect(yield* importSnapshot(snapshot, token)).toMatchObject({
            status: "verified",
            created: 0,
            transitioned: 0,
            existing: 49,
          })
          yield* todos.edit({
            id: "task-02",
            expectedRevision: 2,
            title: "Owner changed this",
            description: "Preserve this edit",
            priority: 3,
            project: null,
          })
          const changed = yield* todos.list({ limit: 100 })
          const rejected = yield* importSnapshot(snapshot, token).pipe(
            Effect.result,
          )
          expect(rejected).toMatchObject({
            _tag: "Failure",
            failure: { stage: "reconcile", id: "task-02" },
          })
          expect(yield* todos.list({ limit: 100 })).toEqual(changed)
        }).pipe(Effect.provideService(HttpClient.HttpClient, client))
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mergeAll(Todos.Todos.layer, Notes.layer, Catalog.layer).pipe(
              Layer.provide(context),
            ),
            NodeServices.layer,
            NodeHttpClient.layerNodeHttp,
          ),
        ),
      ),
    ),
  )
})
