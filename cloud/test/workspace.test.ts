import { env } from "cloudflare:test"
import { eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Effect, Layer } from "effect"
import { describe, expect, it } from "vitest"
import { D1Binding } from "../src/storage/D1.ts"
import { Catalog } from "../src/workspace/Catalog.ts"
import * as Live from "../src/workspace/Live.ts"
import { Notes } from "../src/workspace/Notes.ts"
import { Metadata } from "../src/workspace/Metadata.ts"
import type { Target as MetadataTarget } from "../src/workspace/MetadataModel.ts"
import { Todos } from "../src/workspace/Todos.ts"
import type { Todo } from "../src/workspace/TodoModel.ts"
import { WorkspaceStore } from "../src/workspace/WorkspaceStore.ts"
import {
  notes as noteRows,
  tasks as taskRows,
} from "../src/workspace/schema.ts"
import { convertSnapshots } from "../src/workspace/Snapshots.ts"

const layer = Live.layer.pipe(Layer.provide(Layer.succeed(D1Binding, env.DB)))
const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    Todos | Notes | Catalog | Metadata | WorkspaceStore
  >,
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
  it("keeps reminder schedules and reopens closed tasks", async () => {
    await run(
      Effect.gen(function* () {
        const todos = yield* Todos
        const reminder = yield* todos.capture({
          ...capture("sync-reminder"),
          due: 1_000,
          repeat: "weekly",
        })
        expect([reminder.due, reminder.repeat]).toEqual([1_000, "weekly"])
        const plain = yield* todos.capture(capture("sync-plain"))
        expect([plain.due, plain.repeat]).toEqual([null, null])
        const renamed = yield* todos.edit({
          ...capture("sync-reminder"),
          title: "Renamed",
          expectedRevision: 1,
        })
        expect([renamed.due, renamed.repeat]).toEqual([1_000, "weekly"])
        const cleared = yield* todos.edit({
          ...capture("sync-reminder"),
          expectedRevision: 2,
          due: null,
        })
        expect([cleared.due, cleared.repeat]).toEqual([null, "weekly"])
        expect(
          (yield* todos
            .reopen({ id: "sync-plain", expectedRevision: 1 })
            .pipe(Effect.flip)).reason,
        ).toBe("invalid_transition")
        yield* todos.triage({
          changes: [
            { _tag: "Complete", id: "sync-plain", expectedRevision: 1 },
            { _tag: "Complete", id: "sync-reminder", expectedRevision: 3 },
          ],
        })
        const reopened = yield* todos.reopen({
          id: "sync-plain",
          expectedRevision: 2,
        })
        expect([reopened.status, reopened.revision]).toEqual(["todo", 3])
      }),
    )
  })

  it("preserves legacy projections and guards immutable capture metadata", async () => {
    await run(
      Effect.gen(function* () {
        const todos = yield* Todos
        const notes = yield* Notes
        const metadata = yield* Metadata
        const task = yield* todos.capture({
          ...capture("metadata-task"),
          authoredBy: "agent",
          handoff: "needs_human",
        })
        const note = yield* notes.capture({
          id: "metadata-note",
          title: "Note",
          body: "Body",
          project: null,
        })
        expect(Object.hasOwn(task, "authoredBy")).toBe(false)
        expect(Object.hasOwn(note, "handoff")).toBe(false)
        expect(yield* metadata.get({ kind: "task", id: task.id })).toEqual({
          kind: "task",
          id: task.id,
          revision: 1,
          authoredBy: "agent",
          handoff: "needs_human",
        })
        expect(
          (yield* todos
            .capture({ ...capture(task.id), authoredBy: "human" })
            .pipe(Effect.flip)).reason,
        ).toBe("conflict")
        expect(yield* metadata.get({ kind: "note", id: note.id })).toEqual({
          kind: "note",
          id: note.id,
          revision: 1,
          authoredBy: "unknown",
          handoff: "none",
        })
        yield* todos.edit({
          ...capture(task.id),
          title: "Edited",
          expectedRevision: 1,
        })
        const set = yield* metadata.setHandoff({
          kind: "task",
          id: task.id,
          expectedRevision: 2,
          handoff: "ready_for_agent",
        })
        expect(set).toEqual({
          kind: "task",
          id: task.id,
          revision: 3,
          authoredBy: "agent",
          handoff: "ready_for_agent",
        })
        expect(
          (yield* metadata
            .setHandoff({
              kind: "task",
              id: task.id,
              expectedRevision: 2,
              handoff: "none",
            })
            .pipe(Effect.flip)).reason,
        ).toBe("conflict")
        expect(
          (yield* metadata.list({
            kind: "task",
            authoredBy: "agent",
            handoff: "ready_for_agent",
            limit: 10,
          })).entries,
        ).toEqual([set])
        expect((yield* todos.list({ limit: 10 })).tasks[0]?.revision).toBe(3)
        expect((yield* notes.get({ id: note.id })).title).toBe("Note")
        yield* metadata.setHandoff({
          kind: "note",
          id: note.id,
          expectedRevision: 1,
          handoff: "ready_for_human",
        })
        yield* notes.edit({
          id: note.id,
          title: "Edited",
          body: "Body",
          project: null,
          expectedRevision: 2,
        })
        expect(yield* metadata.get({ kind: "note", id: note.id })).toEqual({
          kind: "note",
          id: note.id,
          revision: 3,
          authoredBy: "unknown",
          handoff: "ready_for_human",
        })
      }),
    )
    const competing = await Promise.all([
      run(
        Effect.gen(function* () {
          const metadata = yield* Metadata
          return yield* metadata
            .setHandoff({
              kind: "task",
              id: "metadata-task",
              expectedRevision: 3,
              handoff: "ready_for_human",
            })
            .pipe(
              Effect.match({
                onSuccess: () => "saved",
                onFailure: (error) => error.reason,
              }),
            )
        }),
      ),
      run(
        Effect.gen(function* () {
          const todos = yield* Todos
          return yield* todos
            .edit({
              ...capture("metadata-task"),
              title: "Concurrent",
              expectedRevision: 3,
            })
            .pipe(
              Effect.match({
                onSuccess: () => "saved",
                onFailure: (error) => error.reason,
              }),
            )
        }),
      ),
    ])
    expect(competing.sort()).toEqual(["conflict", "saved"])
    const final = await run(
      Effect.gen(function* () {
        const metadata = yield* Metadata
        return yield* metadata.get({ kind: "task", id: "metadata-task" })
      }),
    )
    expect(final.authoredBy).toBe("agent")
    expect(final.revision).toBe(4)
  })
  it("pages a large workspace and preserves guarded graph and triage operations", async () => {
    const db = drizzle(env.DB)
    const statements: string[] = []
    const batches: number[] = []
    const bindings: Array<{
      readonly sql: string
      readonly values: ReadonlyArray<unknown>
    }> = []
    const recorded: D1Database = {
      prepare: (text) => {
        statements.push(text)
        return new Proxy(env.DB.prepare(text), {
          get: (target, key) => {
            if (key === "bind")
              return (...values: unknown[]) => {
                bindings.push({ sql: text, values })
                return target.bind(...values)
              }
            return Reflect.get(target, key, target)
          },
        })
      },
      batch: <T>(queries: D1PreparedStatement[]) => {
        batches.push(queries.length)
        return env.DB.batch<T>(queries)
      },
      exec: (text) => env.DB.exec(text),
      withSession: (constraint) => env.DB.withSession(constraint),
      dump: () => env.DB.dump(),
    }
    const recordedLayer = Live.layer.pipe(
      Layer.provide(Layer.succeed(D1Binding, recorded)),
    )
    const budget = () => {
      const result = { statements: [...statements], batches: [...batches] }
      statements.length = 0
      batches.length = 0
      return result
    }
    const exercise = (id: string) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const todos = yield* Todos
          const notes = yield* Notes
          yield* todos.capture(capture(id))
          yield* todos.edit({
            ...capture(id),
            title: "Changed",
            expectedRevision: 1,
          })
          yield* notes.capture({ id, title: id, body: "", project: null })
          yield* notes.edit({
            id,
            title: "Changed",
            body: "",
            project: null,
            expectedRevision: 1,
          })
        }).pipe(Effect.provide(recordedLayer)),
      )
    await exercise("zz-budget-small")
    const smallBudget = budget()
    bindings.length = 0
    await db.delete(taskRows).where(eq(taskRows.id, "zz-budget-small"))
    await db.delete(noteRows).where(eq(noteRows.id, "zz-budget-small"))
    for (let start = 0; start < 1300; start += 5) {
      await db.insert(taskRows).values(
        Array.from({ length: 5 }, (_, index) => ({
          ...capture(`bulk-${String(start + index).padStart(4, "0")}`),
          title: start + index === 1250 ? "İstanbul" : "Other",
          sources: "[]",
          status: "todo",
          revision: 1,
          createdAt: 1,
          updatedAt: 1,
        })),
      )
    }
    await env.DB.prepare(
      `WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM n WHERE x < 510)
       INSERT INTO workspace_notes (id, title, body, project, state, revision, created_at, updated_at)
       SELECT 'note-' || printf('%04d', x), 'Note', '', NULL, 'active', 1, 1, 1 FROM n`,
    ).run()
    await exercise("zz-budget-large")
    const largeBudget = budget()
    expect(largeBudget).toEqual(smallBudget)
    expect(largeBudget.batches).toEqual([4, 6, 4, 6, 4, 6, 4, 6])
    const selects = largeBudget.statements.filter((statement) =>
      statement.trimStart().toLowerCase().startsWith("select"),
    )
    expect(selects).toHaveLength(16)
    expect(selects.every((statement) => /\bwhere\b/i.test(statement))).toBe(
      true,
    )
    for (const table of ["workspace_tasks", "workspace_notes"]) {
      const tableReads = selects.filter((statement) =>
        statement.includes(`from "${table}"`),
      )
      expect(tableReads.length).toBeGreaterThan(0)
      expect(
        tableReads.every(
          (statement) =>
            statement.includes("where false") ||
            statement.includes(`where "${table}"."id" in (?)`),
        ),
      ).toBe(true)
      const targeted = bindings.filter(({ sql }) =>
        sql.includes(`from "${table}" where "${table}"."id" in (?)`),
      )
      expect(targeted).toHaveLength(2)
      expect(
        targeted.every(
          ({ values }) =>
            values.length === 1 && values[0] === "zz-budget-large",
        ),
      ).toBe(true)
    }
    expect(
      selects.some((statement) =>
        /workspace_(projects|tags|memberships|tag_assignments|relationships|legacy_mappings)/i.test(
          statement,
        ),
      ),
    ).toBe(false)
    await db.delete(taskRows).where(eq(taskRows.id, "zz-budget-large"))
    await db.delete(noteRows).where(eq(noteRows.id, "zz-budget-large"))
    await run(
      Effect.gen(function* () {
        const todos = yield* Todos
        const notes = yield* Notes
        const store = yield* WorkspaceStore
        const catalog = yield* Catalog
        const snapshot = yield* store.read
        expect(snapshot.tasks).toHaveLength(1300)
        expect(snapshot.notes).toHaveLength(510)
        expect((yield* notes.get({ id: "note-0509" })).title).toBe("Note")
        expect(
          (yield* notes.list({ after: "note-0500", limit: 100 })).notes,
        ).toHaveLength(10)
        const found = yield* todos.list({ query: "i̇stanbul", limit: 10 })
        expect(found.tasks.map((task) => task.id)).toEqual(["bulk-1250"])
        const exact = yield* todos.list({ after: "bulk-1199", limit: 100 })
        expect(exact.tasks).toHaveLength(100)
        expect(exact.next).toBeNull()
        const over = yield* todos.list({ after: "bulk-1100", limit: 100 })
        expect(over.tasks).toHaveLength(100)
        expect(over.next).toBe("bulk-1200")
        const first = yield* todos.list({ limit: 100 })
        expect(first.tasks).toHaveLength(100)
        expect(first.next).not.toBeNull()
        expect(
          (yield* todos.list({
            ...(first.next === null ? {} : { after: first.next }),
            limit: 100,
          })).tasks[0]?.id,
        ).toBe("bulk-0100")
        expect(
          (yield* todos
            .triage({
              changes: [
                { _tag: "Complete", id: "bulk-0000", expectedRevision: 1 },
                { _tag: "Complete", id: "bulk-0001", expectedRevision: 2 },
              ],
            })
            .pipe(Effect.flip)).reason,
        ).toBe("conflict")
        expect((yield* todos.list({ limit: 1 })).tasks[0]?.status).toBe("todo")
        yield* todos.capture(capture("new-after-snapshot"))
        expect(
          (yield* store.commit(snapshot, snapshot).pipe(Effect.flip)).reason,
        ).toBe("conflict")
        const beforeCatalog = yield* store.readRows(["bulk-0000"], [])
        const project = yield* catalog.createProject({
          expectedRevision: 1,
          id: "project-large",
          name: "Large",
          description: "",
        })
        expect(
          (yield* store.commit(beforeCatalog, beforeCatalog).pipe(Effect.flip))
            .reason,
        ).toBe("conflict")
        const attached = yield* catalog.attachProject({
          expectedRevision: project.revision,
          projectId: "project-large",
          entity: { kind: "task", id: "bulk-1250" },
        })
        expect(attached.memberships).toHaveLength(1)
        expect((yield* store.read).tasks).toHaveLength(1301)
      }),
    )
  })

  it("rejects corrupt persisted workspace revisions before scanning", async () => {
    await env.DB.prepare(
      "INSERT INTO workspace_state (id, revision, catalog_revision) VALUES (1, -1, 1)",
    ).run()
    await run(
      Effect.gen(function* () {
        const todos = yield* Todos
        const notes = yield* Notes
        const store = yield* WorkspaceStore
        expect(
          (yield* todos.list({ limit: 100 }).pipe(Effect.flip)).reason,
        ).toBe("corrupt_store")
        expect(
          (yield* notes.list({ limit: 100 }).pipe(Effect.flip)).reason,
        ).toBe("corrupt_store")
        expect((yield* store.read.pipe(Effect.flip)).reason).toBe(
          "corrupt_store",
        )
      }),
    )
    await env.DB.prepare(
      "UPDATE workspace_state SET revision = 1 WHERE id = 1",
    ).run()
    await env.DB.prepare(
      `INSERT INTO workspace_tasks (id, title, description, project, priority, status, revision, sources, created_at, updated_at)
       VALUES ('invalid-revision', 'Invalid', '', NULL, 1, 'todo', 'bad', '[]', 1, 1)`,
    ).run()
    await run(
      Effect.gen(function* () {
        const todos = yield* Todos
        expect(
          (yield* todos.list({ limit: 100 }).pipe(Effect.flip)).reason,
        ).toBe("corrupt_store")
        expect(
          (yield* todos
            .complete({ id: "invalid-revision", expectedRevision: 1 })
            .pipe(Effect.flip)).reason,
        ).toBe("corrupt_store")
      }),
    )
  })

  it("isolates unrelated corrupt rows and refuses to read or change them", async () => {
    await run(
      Effect.gen(function* () {
        const todos = yield* Todos
        const notes = yield* Notes
        expect(
          (yield* todos.capture(capture("")).pipe(Effect.flip)).reason,
        ).toBe("invalid_input")
        yield* todos.capture({ ...capture("retained"), sources: [source] })
        yield* notes.capture({
          id: "corrupt-note",
          title: "Valid",
          body: "Body",
          project: null,
        })
      }),
    )
    await drizzle(env.DB)
      .update(taskRows)
      .set({ sources: "{" })
      .where(eq(taskRows.id, "retained"))
    await drizzle(env.DB)
      .update(noteRows)
      .set({ title: "" })
      .where(eq(noteRows.id, "corrupt-note"))
    await run(
      Effect.gen(function* () {
        const todos = yield* Todos
        const metadata = yield* Metadata
        yield* todos.capture(capture("new"))
        const targets: ReadonlyArray<MetadataTarget> = [
          { kind: "task", id: "retained" },
          { kind: "note", id: "corrupt-note" },
        ]
        for (const target of targets) {
          expect((yield* metadata.get(target).pipe(Effect.flip)).reason).toBe(
            "corrupt_store",
          )
          expect(
            (yield* metadata
              .list({ kind: target.kind, handoff: "none", limit: 100 })
              .pipe(Effect.flip)).reason,
          ).toBe("corrupt_store")
          expect(
            (yield* metadata
              .setHandoff({
                ...target,
                expectedRevision: 1,
                handoff: "ready_for_agent",
              })
              .pipe(Effect.flip)).reason,
          ).toBe("corrupt_store")
        }
        expect(
          (yield* todos
            .complete({ id: "retained", expectedRevision: 1 })
            .pipe(Effect.flip)).reason,
        ).toBe("corrupt_store")
        expect(
          (yield* todos.list({ limit: 100 }).pipe(Effect.flip)).reason,
        ).toBe("corrupt_store")
        expect(
          (yield* (yield* WorkspaceStore).read.pipe(Effect.flip)).reason,
        ).toBe("corrupt_store")
      }),
    )
    const rows = await drizzle(env.DB).select().from(taskRows)
    expect(rows.find((row) => row.id === "retained")?.sources).toBe("{")
    expect(rows.find((row) => row.id === "retained")?.revision).toBe(1)
    expect(rows.find((row) => row.id === "new")).toBeDefined()
    const [note] = await drizzle(env.DB)
      .select()
      .from(noteRows)
      .where(eq(noteRows.id, "corrupt-note"))
    expect(note).toMatchObject({ title: "", revision: 1, handoff: "none" })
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
                due: null,
                repeat: null,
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

  it("retains imported task records and accepts growth without losing IDs", async () => {
    await run(
      Effect.gen(function* () {
        const store = yield* WorkspaceStore
        const before = yield* store.read
        const tasks: Todo[] = Array.from({ length: 500 }, (_, index) => ({
          ...capture(`task-${String(index).padStart(3, "0")}`),
          due: null,
          repeat: null,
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
        yield* todos.capture(capture("overflow"))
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
                task.id === "overflow" ||
                (task.revision === 7 &&
                  task.sources[0]?.externalId === source.externalId),
            ),
          ).toBe(true)
          after = page.next ?? undefined
        } while (after !== undefined)
        expect(ids).toEqual(["overflow", ...tasks.map((task) => task.id)])
      }),
    )
  })
})
