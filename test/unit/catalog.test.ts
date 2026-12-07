import { SqliteClient } from "@effect/sql-sqlite-node"
import { Context, Effect, Layer, Schema, Stream, type Scope } from "effect"
import { KeyValueStore } from "effect/persistence"
import { SqlClient } from "effect/sql"
import { expect, test } from "vitest"
import { PluginContext } from "../../src/Plugin.ts"
import { Catalog } from "../../src/plugins/todos/Catalog.ts"
import * as C from "../../src/plugins/todos/CatalogModel.ts"
import * as CatalogTools from "../../src/plugins/todos/CatalogTools.ts"
import { Notes } from "../../src/plugins/todos/Notes.ts"
import { Todos } from "../../src/plugins/todos/Todos.ts"

const fixture = <A, E>(
  run: Effect.Effect<
    A,
    E,
    Catalog | Todos | Notes | PluginContext | Scope.Scope | SqlClient.SqlClient
  >,
) =>
  Effect.runPromise(
    Effect.scoped(
      run.pipe(
        Effect.provide(
          Layer.mergeAll(Catalog.layer, Todos.layer, Notes.layer).pipe(
            Layer.provideMerge(
              Layer.effect(
                PluginContext,
                Effect.gen(function* () {
                  return {
                    name: "todos",
                    owners: [],
                    store: yield* KeyValueStore.KeyValueStore,
                  }
                }),
              ).pipe(
                Layer.provideMerge(
                  KeyValueStore.layerSql({ table: "plugin_kv_todos" }).pipe(
                    Layer.provideMerge(
                      SqliteClient.layer({ filename: ":memory:" }),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  )
const reason = <A>(effect: Effect.Effect<A, C.CatalogError>) =>
  effect.pipe(Effect.result)
const note = { kind: "note", id: "note" } satisfies C.Entity
const task = { kind: "task", id: "task" } satisfies C.Entity
const project = { kind: "project", id: "project" } satisfies C.Entity
const otherProject = { kind: "project", id: "other" } satisfies C.Entity

test("SQLite catalog organizes all existing kinds without rewriting legacy content, and queries bounded neighborhoods", async () => {
  await fixture(
    Effect.gen(function* () {
      const catalog = yield* Catalog
      const todos = yield* Todos
      const notes = yield* Notes
      const { store } = yield* PluginContext
      yield* todos.capture({
        id: task.id,
        title: "Build search",
        description: "Keep exact body",
        project: null,
        priority: 2,
      })
      yield* notes.capture({
        id: note.id,
        title: "Search design",
        body: "Searchable body",
        project: "legacy",
      })
      const toolkit = yield* CatalogTools.tools.pipe(
        Effect.provide(CatalogTools.handlers),
      )
      const emptyCatalog = yield* catalog.get({})
      const invalidCalls = [
        {
          name: "catalog_project_create",
          input: {
            id: "must-not-save",
            name: "Rejected",
            description: "",
            expectedRevision: 1,
            execute: "sample-private-excess-value",
          },
        },
        {
          name: "catalog_relationship_attach",
          input: {
            kind: "relates_to",
            expectedRevision: 1,
            from: { ...task, execute: "sample-private-excess-value" },
            to: note,
          },
        },
      ] satisfies ReadonlyArray<{
        name: "catalog_project_create" | "catalog_relationship_attach"
        input: Schema.Json
      }>
      for (const invalid of invalidCalls) {
        const result = yield* toolkit
          .handle(invalid.name, invalid.input)
          .pipe(Effect.flatMap(Stream.runCollect), Effect.result)
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { reason: { _tag: "ToolParameterValidationError" } },
        })
        expect(JSON.stringify(result)).not.toContain(
          "sample-private-excess-value",
        )
        expect(yield* catalog.get({})).toEqual(emptyCatalog)
      }
      const before = yield* Effect.all([
        store.get("workspace"),
        store.get("notes.workspace"),
      ])
      let saved = yield* catalog.createProject({
        id: project.id,
        name: "Named effort",
        description: "Not a repo",
        expectedRevision: 1,
      })
      saved = yield* catalog.createProject({
        id: otherProject.id,
        name: "Another effort",
        description: "",
        expectedRevision: saved.revision,
      })
      const taggedOnly = {
        kind: "project",
        id: "tagged-only",
      } satisfies C.Entity
      saved = yield* catalog.createProject({
        id: taggedOnly.id,
        name: "Unrelated",
        description: "",
        expectedRevision: saved.revision,
      })
      saved = yield* catalog.createTag({
        id: "tag",
        name: "  ＳＥＡＲＣＨ \n Design  ",
        expectedRevision: saved.revision,
      })
      expect(saved.tags[0]?.name).toBe("search design")
      expect(
        yield* reason(
          catalog.createTag({
            id: "collision",
            name: "SEARCH DESIGN",
            expectedRevision: saved.revision,
          }),
        ),
      ).toMatchObject({
        _tag: "Failure",
        failure: { reason: "conflict" },
      })
      for (const entity of [task, note]) {
        saved = yield* catalog.attachProject({
          projectId: project.id,
          entity,
          expectedRevision: saved.revision,
        })
      }
      for (const entity of [task, note, project, taggedOnly]) {
        saved = yield* catalog.attachTag({
          tagId: "tag",
          entity,
          expectedRevision: saved.revision,
        })
      }
      saved = yield* catalog.mapLegacyProject({
        label: "legacy",
        projectId: otherProject.id,
        expectedRevision: saved.revision,
      })
      const relationships: ReadonlyArray<C.Relationship> = [
        { kind: "relates_to", from: task, to: note },
        { kind: "relates_to", from: project, to: otherProject },
        { kind: "relates_to", from: task, to: otherProject },
      ]
      for (const relationship of relationships) {
        saved = yield* catalog.attachRelationship({
          ...relationship,
          expectedRevision: saved.revision,
        })
      }
      const noOp = yield* catalog.attachRelationship({
        kind: "relates_to",
        from: note,
        to: task,
        expectedRevision: saved.revision,
      })
      expect(noOp).toEqual(saved)
      expect(
        yield* catalog.attachProject({
          projectId: project.id,
          entity: task,
          expectedRevision: saved.revision,
        }),
      ).toEqual(saved)
      expect(
        yield* catalog.detachProject({
          projectId: otherProject.id,
          entity: task,
          expectedRevision: saved.revision,
        }),
      ).toEqual(saved)
      const queried = yield* catalog.query({
        query: "SEARCH",
        projectId: project.id,
        tagIds: ["tag"],
        limit: 1,
      })
      expect(queried.nodes.map((node) => node.entity)).toEqual([note])
      expect(queried.next).toBe("note:note")
      expect(
        (yield* catalog.query({
          query: "SEARCH",
          projectId: project.id,
          tagIds: ["tag"],
          after: queried.next ?? "",
          limit: 1,
        })).nodes.map((node) => node.entity),
      ).toEqual([task])
      expect(
        (yield* catalog.query({
          legacyProject: "legacy",
          limit: 100,
        })).nodes.map((node) => node.entity),
      ).toEqual([note])
      expect(
        (yield* catalog.query({ projectId: otherProject.id, limit: 100 }))
          .nodes,
      ).toEqual([])
      const graph = yield* catalog.neighborhood({
        root: project,
        depth: 1,
        limit: 2,
      })
      expect(graph.nodes.map((node) => node.entity)).toEqual([note, project])
      expect(graph.truncated).toBe(true)
      expect(graph.relationships).toEqual([])
      expect(graph.memberships).toEqual([
        { projectId: project.id, entity: note },
      ])
      expect(
        (yield* catalog.neighborhood({
          root: project,
          depth: 0,
          limit: 1,
        })).nodes.map((node) => node.entity),
      ).toEqual([project])
      const complete = yield* catalog.neighborhood({
        root: project,
        depth: 3,
        limit: 100,
      })
      expect(complete.nodes).toHaveLength(4)
      expect(complete.truncated).toBe(false)
      expect(complete.relationships).toHaveLength(3)
      saved = yield* catalog.archiveProject({
        id: project.id,
        expectedRevision: saved.revision,
      })
      expect(saved.memberships).toHaveLength(2)
      expect(saved.relationships).toHaveLength(3)
      expect(
        (yield* catalog.query({
          kinds: ["project"],
          state: "archived",
          limit: 100,
        })).nodes.map((node) => node.entity),
      ).toEqual([project])
      saved = yield* catalog.restoreProject({
        id: project.id,
        expectedRevision: saved.revision,
      })
      saved = yield* catalog.renameTag({
        id: "tag",
        name: "Design",
        expectedRevision: saved.revision,
      })
      saved = yield* catalog.editProject({
        id: project.id,
        name: "Renamed effort",
        description: "Updated",
        expectedRevision: saved.revision,
      })
      expect(saved.tags[0]?.name).toBe("design")
      expect(saved.tagAssignments).toHaveLength(4)
      expect(
        yield* Effect.all([
          store.get("workspace"),
          store.get("notes.workspace"),
        ]),
      ).toEqual(before)
      const context = yield* Layer.build(Layer.fresh(Catalog.layer))
      const reopened = yield* Effect.service(Catalog).pipe(
        Effect.provide(context),
      )
      expect(yield* reopened.get({})).toEqual(saved)
      saved = yield* catalog.detachRelationship({
        kind: "relates_to",
        from: task,
        to: note,
        expectedRevision: saved.revision,
      })
      saved = yield* catalog.detachTag({
        tagId: "tag",
        entity: task,
        expectedRevision: saved.revision,
      })
      saved = yield* catalog.detachProject({
        projectId: project.id,
        entity: task,
        expectedRevision: saved.revision,
      })
      saved = yield* catalog.unmapLegacyProject({
        label: "legacy",
        projectId: otherProject.id,
        expectedRevision: saved.revision,
      })
      expect(saved.relationships).toHaveLength(2)
      expect(saved.tagAssignments).toHaveLength(3)
      expect(saved.memberships).toHaveLength(1)
      expect(saved.legacyMappings).toEqual([])
    }),
  )
})

test("catalog serializes racing revisions, rejects dangling/kind-invalid links and dependency cycles without losing associations", async () => {
  await fixture(
    Effect.gen(function* () {
      const catalog = yield* Catalog
      const todos = yield* Todos
      const notes = yield* Notes
      for (const id of ["a", "b", "c"]) {
        yield* todos.capture({
          id,
          title: id,
          description: "",
          priority: 1,
          project: null,
        })
      }
      yield* notes.capture({
        id: "note",
        title: "Reference",
        body: "",
        project: null,
      })
      const raced = yield* Effect.all(
        [
          reason(
            catalog.createProject({
              id: "a",
              name: "A",
              description: "",
              expectedRevision: 1,
            }),
          ),
          reason(
            catalog.createProject({
              id: "b",
              name: "B",
              description: "",
              expectedRevision: 1,
            }),
          ),
        ],
        { concurrency: 2 },
      )
      expect(raced.filter((entry) => entry._tag === "Success")).toHaveLength(1)
      expect(raced.filter((entry) => entry._tag === "Failure")).toMatchObject([
        { failure: { reason: "conflict" } },
      ])
      let saved = yield* catalog.get({})
      for (const [from, to] of [
        ["a", "b"],
        ["b", "c"],
      ]) {
        if (from === undefined || to === undefined) throw new Error("fixture")
        saved = yield* catalog.attachRelationship({
          kind: "depends_on",
          from: { kind: "task", id: from },
          to: { kind: "task", id: to },
          expectedRevision: saved.revision,
        })
      }
      expect(
        yield* reason(
          catalog.attachRelationship({
            kind: "depends_on",
            from: { kind: "task", id: "c" },
            to: { kind: "task", id: "a" },
            expectedRevision: saved.revision,
          }),
        ),
      ).toMatchObject({
        _tag: "Failure",
        failure: { reason: "dependency_cycle" },
      })
      for (const relationship of [
        { kind: "relates_to", from: note, to: note },
        { kind: "depends_on", from: note, to: { kind: "task", id: "a" } },
        { kind: "implements", from: note, to: { kind: "task", id: "a" } },
      ] satisfies C.Relationship[]) {
        expect(
          yield* reason(
            catalog.attachRelationship({
              ...relationship,
              expectedRevision: saved.revision,
            }),
          ),
        ).toMatchObject({
          _tag: "Failure",
          failure: { reason: "invalid_input" },
        })
      }
      expect(
        yield* reason(
          catalog.attachRelationship({
            kind: "relates_to",
            from: note,
            to: { kind: "task", id: "missing" },
            expectedRevision: saved.revision,
          }),
        ),
      ).toMatchObject({
        _tag: "Failure",
        failure: { reason: "not_found" },
      })
      expect(
        yield* reason(
          catalog.detachRelationship({
            kind: "depends_on",
            from: { kind: "task", id: "a" },
            to: { kind: "task", id: "b" },
            expectedRevision: 1,
          }),
        ),
      ).toMatchObject({
        _tag: "Failure",
        failure: { reason: "conflict" },
      })
      expect(yield* catalog.get({})).toEqual(saved)
      saved = yield* catalog.attachRelationship({
        kind: "implements",
        from: { kind: "task", id: "a" },
        to: note,
        expectedRevision: saved.revision,
      })
      yield* notes.archive({ id: "note", expectedRevision: 1 })
      yield* todos.complete({ id: "a", expectedRevision: 1 })
      expect(yield* catalog.get({})).toEqual(saved)
      expect(
        (yield* catalog.query({
          kinds: ["task"],
          state: "archived",
          taskStatus: "done",
          limit: 100,
        })).nodes.map((node) => node.entity.id),
      ).toEqual(["a"])
    }),
  )
})

test("malformed, future, duplicate, cyclic and dangling persisted catalogs fail closed without overwriting their exact bytes", async () => {
  await fixture(
    Effect.gen(function* () {
      const catalog = yield* Catalog
      const { store } = yield* PluginContext
      const saved = yield* catalog.createProject({
        id: "p",
        name: "P",
        description: "",
        expectedRevision: 1,
      })
      const variants = [
        "broken",
        JSON.stringify({ version: 2, catalog: saved }),
        JSON.stringify({ version: 1, catalog: { ...saved, surprise: true } }),
        JSON.stringify({
          version: 1,
          catalog: {
            ...saved,
            projects: [...saved.projects, ...saved.projects],
          },
        }),
        JSON.stringify({
          version: 1,
          catalog: {
            ...saved,
            memberships: [
              {
                projectId: "p",
                entity: { kind: "task", id: "absent-exact-id" },
              },
            ],
          },
        }),
        JSON.stringify({
          version: 1,
          catalog: {
            ...saved,
            relationships: [{ kind: "depends_on", from: task, to: task }],
          },
        }),
      ]
      for (const bytes of variants) {
        yield* store.set("catalog.workspace", bytes)
        expect(yield* reason(catalog.get({}))).toMatchObject({
          _tag: "Failure",
          failure: { reason: "corrupt_store" },
        })
        expect(
          yield* reason(
            catalog.createTag({
              id: "new",
              name: "New",
              expectedRevision: saved.revision,
            }),
          ),
        ).toMatchObject({
          _tag: "Failure",
          failure: { reason: "corrupt_store" },
        })
        expect(yield* store.get("catalog.workspace")).toBe(bytes)
      }
      yield* store.set(
        "catalog.workspace",
        JSON.stringify({
          version: 1,
          catalog: { ...saved, revision: Number.MAX_SAFE_INTEGER },
        }),
      )
      expect(
        yield* reason(
          catalog.createTag({
            id: "new",
            name: "New",
            expectedRevision: Number.MAX_SAFE_INTEGER,
          }),
        ),
      ).toMatchObject({
        _tag: "Failure",
        failure: { reason: "capacity" },
      })
      const full = JSON.stringify({
        version: 1,
        catalog: {
          ...saved,
          tags: Array.from({ length: 500 }, (_, index) => ({
            id: `tag-${index}`,
            name: `tag ${index}`,
            createdAt: 0,
          })),
        },
      })
      yield* store.set("catalog.workspace", full)
      expect(
        yield* reason(
          catalog.createTag({
            id: "overflow",
            name: "Overflow",
            expectedRevision: saved.revision,
          }),
        ),
      ).toMatchObject({ _tag: "Failure", failure: { reason: "capacity" } })
      expect(yield* store.get("catalog.workspace")).toBe(full)
      expect(
        Schema.decodeUnknownResult(C.ProjectAssociation)({
          expectedRevision: 1,
          projectId: "p",
          entity: { kind: "project", id: "p" },
        })._tag,
      ).toBe("Failure")
    }),
  )
})

test("catalog uses three indexed snapshot reads regardless of graph size and reconciles a committed save with a lost acknowledgement", async () => {
  await fixture(
    Effect.gen(function* () {
      const plugin = yield* PluginContext
      const todos = yield* Todos
      const sql = yield* SqlClient.SqlClient
      let reads = 0
      let loseAcknowledgement = false
      const counted = {
        ...plugin.store,
        get: (key: string) =>
          Effect.suspend(() => {
            reads++
            return plugin.store.get(key)
          }),
        set: (key: string, value: string | Uint8Array) =>
          plugin.store.set(key, value).pipe(
            Effect.andThen(
              Effect.suspend(() =>
                loseAcknowledgement
                  ? Effect.fail(
                      new KeyValueStore.KeyValueStoreError({
                        method: "set",
                        key,
                        message: "fixture lost acknowledgement",
                      }),
                    )
                  : Effect.void,
              ),
            ),
          ),
      }
      const context = yield* Layer.build(Layer.fresh(Catalog.layer)).pipe(
        Effect.provideService(PluginContext, { ...plugin, store: counted }),
      )
      const catalog = Context.get(context, Catalog)
      expect((yield* catalog.query({ limit: 100 })).nodes).toEqual([])
      expect(reads).toBe(3)
      let saved = yield* catalog.createProject({
        id: "p",
        name: "P",
        description: "",
        expectedRevision: 1,
      })
      for (const id of ["a", "b", "c"]) {
        yield* todos.capture({
          id,
          title: id,
          description: "",
          project: null,
          priority: 1,
        })
        saved = yield* catalog.attachProject({
          projectId: "p",
          entity: { kind: "task", id },
          expectedRevision: saved.revision,
        })
      }
      for (const limit of [1, 3, 100]) {
        reads = 0
        const page = yield* catalog.query({ limit })
        expect(page.nodes).toHaveLength(Math.min(limit, 4))
        expect(reads).toBe(3)
        reads = 0
        const graph = yield* catalog.neighborhood({
          root: { kind: "project", id: "p" },
          depth: 3,
          limit,
        })
        expect(graph.nodes).toHaveLength(Math.min(limit, 4))
        expect(reads).toBe(3)
      }
      const plan = yield* sql<{
        detail: string
      }>`EXPLAIN QUERY PLAN SELECT value, value_type FROM plugin_kv_todos WHERE id = ${"catalog.workspace"}`
      expect(plan.map((row) => row.detail).join(" ")).toContain(
        "USING INDEX sqlite_autoindex_plugin_kv_todos_1 (id=?)",
      )
      loseAcknowledgement = true
      expect(
        yield* reason(
          catalog.createTag({
            id: "tag",
            name: "Reference",
            expectedRevision: saved.revision,
          }),
        ),
      ).toMatchObject({
        _tag: "Failure",
        failure: { reason: "storage" },
      })
      loseAcknowledgement = false
      const recovered = yield* catalog.get({})
      expect(recovered).toMatchObject({
        revision: saved.revision + 1,
        tags: [{ id: "tag", name: "reference" }],
      })
      expect(
        yield* reason(
          catalog.createTag({
            id: "tag",
            name: "Reference",
            expectedRevision: saved.revision,
          }),
        ),
      ).toMatchObject({
        _tag: "Failure",
        failure: { reason: "conflict" },
      })
      expect(
        yield* catalog.createTag({
          id: "tag",
          name: "Reference",
          expectedRevision: recovered.revision,
        }),
      ).toEqual(recovered)
    }),
  )
})
