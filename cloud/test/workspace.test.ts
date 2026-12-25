import { env } from "cloudflare:test"
import { eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Effect, Layer } from "effect"
import { describe, expect, it } from "vitest"
import { D1Binding } from "../src/storage/D1.ts"
import { Catalog } from "../src/workspace/Catalog.ts"
import * as Live from "../src/workspace/Live.ts"
import { Notes } from "../src/workspace/Notes.ts"
import { Todos } from "../src/workspace/Todos.ts"
import type { Todo } from "../src/workspace/TodoModel.ts"
import { WorkspaceStore } from "../src/workspace/WorkspaceStore.ts"
import { tasks as taskRows } from "../src/workspace/schema.ts"
import { convertSnapshots } from "../src/workspace/Snapshots.ts"

const layer = Live.layer.pipe(Layer.provide(Layer.succeed(D1Binding, env.DB)))
const run = <A, E>(
  effect: Effect.Effect<A, E, Todos | Notes | Catalog | WorkspaceStore>,
) => Effect.runPromise(effect.pipe(Effect.provide(layer)))
const capture = (id: string) => ({
  id,
  title: id,
  description: "",
  project: null,
  priority: 1,
})
const source = {
  kind: "discord",
  externalId: "message-1",
  uri: "https://discord.com/channels/1/2/3",
  excerpt: "Owner request",
  attachmentIds: ["attachment-1"],
}

describe("cloud workspace", () => {
  it("refuses corrupt persisted source data instead of overwriting it", async () => {
    await run(
      Effect.gen(function* () {
        const todos = yield* Todos
        expect(
          (yield* todos.capture(capture("")).pipe(Effect.flip)).reason,
        ).toBe("invalid_input")
        yield* todos.capture({ ...capture("retained"), sources: [source] })
      }),
    )
    await drizzle(env.DB)
      .update(taskRows)
      .set({ sources: "{" })
      .where(eq(taskRows.id, "retained"))
    await run(
      Effect.gen(function* () {
        const todos = yield* Todos
        expect(
          (yield* todos.capture(capture("new")).pipe(Effect.flip)).reason,
        ).toBe("corrupt_store")
      }),
    )
    const rows = await drizzle(env.DB).select().from(taskRows)
    expect(rows.map((row) => row.id)).toEqual(["retained"])
    expect(rows[0]?.sources).toBe("{")
  })

  it("persists sources and revisions, pages tasks, and rejects a stale atomic triage", async () => {
    await run(
      Effect.gen(function* () {
        const todos = yield* Todos
        const first = yield* todos.capture({
          ...capture("task-a"),
          project: "legacy",
          sources: [source],
        })
        yield* todos.capture(capture("task-b"))
        yield* todos.capture(capture("task-c"))
        expect(first.sources).toEqual([source])
        const page = yield* todos.list({ limit: 2 })
        expect(page.tasks.map((task) => task.id)).toEqual(["task-a", "task-b"])
        expect(page.next).toBe("task-b")
        const next = yield* todos.list({
          ...(page.next === null ? {} : { after: page.next }),
          limit: 2,
        })
        expect(next.tasks.map((task) => task.id)).toEqual(["task-c"])
        expect(next.next).toBeNull()
        const edited = yield* todos.edit({
          ...capture("task-a"),
          title: "Updated",
          project: "legacy",
          expectedRevision: 1,
        })
        expect(edited.revision).toBe(2)
        expect(edited.sources).toEqual([source])
        const conflict = yield* todos
          .triage({
            changes: [
              { _tag: "Complete", id: "task-b", expectedRevision: 1 },
              { _tag: "Complete", id: "task-a", expectedRevision: 1 },
            ],
          })
          .pipe(Effect.flip)
        expect(conflict.reason).toBe("conflict")
        expect(
          (yield* todos.list({ limit: 100 })).tasks.find(
            (task) => task.id === "task-b",
          )?.status,
        ).toBe("todo")
        const completed = yield* todos.complete({
          id: "task-a",
          expectedRevision: 2,
        })
        expect(completed.status).toBe("done")
        expect(
          (yield* todos.list({ query: "updated", limit: 100 })).tasks.map(
            (task) => task.id,
          ),
        ).toEqual(["task-a"])
        expect(
          (yield* todos.list({ state: "open", limit: 100 })).tasks.map(
            (task) => task.id,
          ),
        ).toEqual(["task-b", "task-c"])
        expect(
          (yield* todos.list({ state: "closed", limit: 100 })).tasks.map(
            (task) => task.id,
          ),
        ).toEqual(["task-a"])
        expect(
          (yield* todos
            .cancel({ id: "task-a", expectedRevision: 3 })
            .pipe(Effect.flip)).reason,
        ).toBe("invalid_transition")
      }),
    )
    const persisted = await run(
      Effect.gen(function* () {
        const todos = yield* Todos
        return yield* todos.list({ project: "legacy", limit: 100 })
      }),
    )
    expect(persisted.tasks[0]?.sources).toEqual([source])
    expect(persisted.tasks[0]?.revision).toBe(3)
  })

  it("keeps notes retrievable after an uncertain save and preserves archive and summary semantics", async () => {
    await run(
      Effect.gen(function* () {
        const notes = yield* Notes
        yield* notes.capture({
          id: "note-a",
          title: "Architecture",
          body: "x".repeat(300),
          project: "legacy",
        })
        yield* notes.capture({
          id: "note-b",
          title: "Decision",
          body: "Searchable BODY",
          project: null,
        })
      }),
    )
    await run(
      Effect.gen(function* () {
        const notes = yield* Notes
        const saved = yield* notes.get({ id: "note-a" })
        expect(saved.body).toHaveLength(300)
        expect(
          (yield* notes
            .capture({ id: "note-a", title: "Retry", body: "", project: null })
            .pipe(Effect.flip)).reason,
        ).toBe("conflict")
        const page = yield* notes.list({ limit: 1 })
        expect(page.notes[0]?.excerpt).toHaveLength(240)
        expect(page.notes[0]).not.toHaveProperty("body")
        expect(page.next).toBe("note-a")
        expect(
          (yield* notes.list({
            limit: 100,
            query: "searchable body",
          })).notes.map((note) => note.id),
        ).toEqual(["note-b"])
        const archived = yield* notes.archive({
          id: "note-a",
          expectedRevision: 1,
        })
        expect(archived.revision).toBe(2)
        expect(
          (yield* notes.list({ limit: 100 })).notes.map((note) => note.id),
        ).toEqual(["note-b"])
        const edited = yield* notes.edit({
          id: "note-a",
          expectedRevision: 2,
          title: "Archived edit",
          body: "Retained",
          project: "legacy",
        })
        expect(edited.state).toBe("archived")
        expect(
          (yield* notes.restore({ id: "note-a", expectedRevision: 3 })).state,
        ).toBe("active")
        expect(
          (yield* notes
            .restore({ id: "note-a", expectedRevision: 4 })
            .pipe(Effect.flip)).reason,
        ).toBe("invalid_transition")
      }),
    )
  })

  it("allows one competing edit and rolls back every row of a stale D1 write", async () => {
    await run(
      Effect.gen(function* () {
        const todos = yield* Todos
        yield* todos.capture(capture("race"))
      }),
    )
    const edit = (title: string) =>
      run(
        Effect.gen(function* () {
          const todos = yield* Todos
          return yield* todos
            .edit({ ...capture("race"), title, expectedRevision: 1 })
            .pipe(
              Effect.match({
                onSuccess: (task) => ({ outcome: "saved", task }),
                onFailure: (error) => ({ outcome: error.reason, task: null }),
              }),
            )
        }),
      )
    const results = await Promise.all([edit("First"), edit("Second")])
    expect(results.map((result) => result.outcome).sort()).toEqual([
      "conflict",
      "saved",
    ])
    await run(
      Effect.gen(function* () {
        const store = yield* WorkspaceStore
        const before = yield* store.read
        yield* store.commit(before, {
          ...before,
          tasks: before.tasks.map((task) => ({
            ...task,
            revision: task.revision + 1,
            title: "Winner",
          })),
        })
        const stale = yield* store
          .commit(before, {
            ...before,
            tasks: [
              ...before.tasks,
              {
                ...capture("must-not-exist"),
                status: "todo",
                sources: [],
                revision: 1,
                createdAt: 0,
                updatedAt: 0,
              },
            ],
          })
          .pipe(Effect.flip)
        expect(stale.reason).toBe("conflict")
        const after = yield* store.read
        expect(after.tasks.map((task) => task.id)).toEqual(["race"])
        expect(after.tasks[0]?.title).toBe("Winner")
      }),
    )
  })

  it("preserves catalog idempotence, normalization, associations, graph traversal and dependency guards", async () => {
    await run(
      Effect.gen(function* () {
        const todos = yield* Todos
        const notes = yield* Notes
        const catalog = yield* Catalog
        yield* todos.capture({ ...capture("task-a"), project: "legacy" })
        yield* todos.capture(capture("task-b"))
        yield* notes.capture({
          id: "note-a",
          title: "Plan",
          body: "Implementation plan",
          project: "legacy",
        })
        let saved = yield* catalog.createProject({
          expectedRevision: 1,
          id: "project-a",
          name: "Project",
          description: "",
        })
        expect(saved.revision).toBe(2)
        saved = yield* catalog.createProject({
          expectedRevision: saved.revision,
          id: "project-a",
          name: "Project",
          description: "",
        })
        expect(saved.revision).toBe(2)
        saved = yield* catalog.createTag({
          expectedRevision: saved.revision,
          id: "tag-a",
          name: "  ＦＯＯ   BAR ",
        })
        expect(saved.tags[0]?.name).toBe("foo bar")
        saved = yield* catalog.attachProject({
          expectedRevision: saved.revision,
          projectId: "project-a",
          entity: { kind: "task", id: "task-a" },
        })
        saved = yield* catalog.attachTag({
          expectedRevision: saved.revision,
          tagId: "tag-a",
          entity: { kind: "task", id: "task-a" },
        })
        saved = yield* catalog.mapLegacyProject({
          expectedRevision: saved.revision,
          label: "legacy",
          projectId: "project-a",
        })
        expect(
          (yield* catalog.query({
            projectId: "project-a",
            tagIds: ["tag-a"],
            limit: 100,
          })).nodes.map((node) => node.entity.id),
        ).toEqual(["task-a"])
        saved = yield* catalog.attachRelationship({
          expectedRevision: saved.revision,
          kind: "implements",
          from: { kind: "task", id: "task-a" },
          to: { kind: "note", id: "note-a" },
        })
        saved = yield* catalog.attachRelationship({
          expectedRevision: saved.revision,
          kind: "depends_on",
          from: { kind: "task", id: "task-a" },
          to: { kind: "task", id: "task-b" },
        })
        expect(
          (yield* catalog
            .attachRelationship({
              expectedRevision: saved.revision,
              kind: "depends_on",
              from: { kind: "task", id: "task-b" },
              to: { kind: "task", id: "task-a" },
            })
            .pipe(Effect.flip)).reason,
        ).toBe("dependency_cycle")
        const graph = yield* catalog.neighborhood({
          root: { kind: "task", id: "task-a" },
          depth: 1,
          limit: 100,
        })
        expect(graph.nodes.map((node) => node.entity.id)).toEqual([
          "note-a",
          "project-a",
          "task-a",
          "task-b",
        ])
        expect(
          (yield* catalog.neighborhood({
            root: { kind: "task", id: "task-a" },
            depth: 1,
            limit: 2,
          })).truncated,
        ).toBe(true)
        saved = yield* catalog.attachRelationship({
          expectedRevision: saved.revision,
          kind: "relates_to",
          from: { kind: "task", id: "task-b" },
          to: { kind: "note", id: "note-a" },
        })
        expect(
          saved.relationships.find(
            (relationship) => relationship.kind === "relates_to",
          )?.from.kind,
        ).toBe("note")
        saved = yield* catalog.archiveProject({
          expectedRevision: saved.revision,
          id: "project-a",
        })
        expect(
          (yield* catalog.query({
            kinds: ["project"],
            state: "archived",
            limit: 100,
          })).nodes,
        ).toHaveLength(1)
        saved = yield* catalog.restoreProject({
          expectedRevision: saved.revision,
          id: "project-a",
        })
        saved = yield* catalog.detachTag({
          expectedRevision: saved.revision,
          tagId: "tag-a",
          entity: { kind: "task", id: "task-a" },
        })
        saved = yield* catalog.detachProject({
          expectedRevision: saved.revision,
          projectId: "project-a",
          entity: { kind: "task", id: "task-a" },
        })
        saved = yield* catalog.unmapLegacyProject({
          expectedRevision: saved.revision,
          label: "legacy",
          projectId: "project-a",
        })
        expect(saved.memberships).toEqual([])
        expect(saved.tagAssignments).toEqual([])
        expect(saved.legacyMappings).toEqual([])
      }),
    )
  })

  it("retains all 500 imported task records and refuses capacity growth without losing IDs", async () => {
    await run(
      Effect.gen(function* () {
        const store = yield* WorkspaceStore
        const before = yield* store.read
        const tasks: Todo[] = Array.from({ length: 500 }, (_, index) => ({
          ...capture(`task-${String(index).padStart(3, "0")}`),
          sources: [source],
          status: "done",
          revision: 7,
          createdAt: 1,
          updatedAt: 2,
        }))
        const converted = yield* convertSnapshots({
          tasks: { version: 1, tasks },
          notes: {
            version: 1,
            notes: [
              {
                id: "archived-import",
                title: "Historical",
                body: "Preserved",
                project: "legacy",
                state: "archived",
                revision: 9,
                createdAt: 1,
                updatedAt: 2,
              },
            ],
          },
          catalog: { version: 1, catalog: before.catalog },
        })
        const duplicate = yield* convertSnapshots({
          tasks: {
            version: 1,
            tasks: tasks.slice(0, 1).flatMap((task) => [task, task]),
          },
          notes: { version: 1, notes: [] },
          catalog: { version: 1, catalog: before.catalog },
        }).pipe(Effect.flip)
        expect(duplicate.reason).toBe("corrupt_store")
        yield* store.commit(before, { ...before, ...converted })
        const notes = yield* Notes
        expect((yield* notes.get({ id: "archived-import" })).revision).toBe(9)
        expect((yield* notes.get({ id: "archived-import" })).state).toBe(
          "archived",
        )
        const todos = yield* Todos
        expect(
          (yield* todos.capture(capture("overflow")).pipe(Effect.flip)).reason,
        ).toBe("capacity")
        const ids: string[] = []
        let after: string | undefined
        do {
          const page = yield* todos.list({
            limit: 100,
            ...(after === undefined ? {} : { after }),
          })
          ids.push(...page.tasks.map((task) => task.id))
          expect(
            page.tasks.every(
              (task) =>
                task.revision === 7 &&
                task.sources[0]?.externalId === source.externalId,
            ),
          ).toBe(true)
          after = page.next ?? undefined
        } while (after !== undefined)
        expect(ids).toEqual(tasks.map((task) => task.id))
      }),
    )
  })
})
