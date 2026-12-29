import { and, asc, eq, gt, inArray, sql } from "drizzle-orm"
import type { BatchItem } from "drizzle-orm/batch"
import { drizzle } from "drizzle-orm/d1"
import { DateTime, Effect, Layer, Match, Schema } from "effect"
import { D1Binding } from "../storage/D1.ts"
import * as S from "../sync/schema.ts"
import * as Graph from "./CatalogGraph.ts"
import * as Catalog from "./CatalogModel.ts"
import * as Note from "./Note.ts"
import * as M from "./MetadataModel.ts"
import * as T from "./schema.ts"
import * as Todo from "./TodoModel.ts"
import {
  type SyncCommit,
  Workspace,
  WorkspaceError,
  WorkspaceStore,
} from "./WorkspaceStore.ts"

const failed = () => new WorkspaceError({ reason: "storage" })
const changed = <A>(
  before: ReadonlyArray<A>,
  after: ReadonlyArray<A>,
  key: (value: A) => string,
) => {
  const old = new Map(
    before.map((value) => [key(value), JSON.stringify(value)]),
  )
  const current = new Set(after.map(key))
  return {
    put: after.filter((value) => old.get(key(value)) !== JSON.stringify(value)),
    remove: before.filter((value) => !current.has(key(value))),
  }
}
const revisionConflict = (error: unknown): boolean => {
  if (!(error instanceof Error)) return false
  if (error.message.includes("workspace_revision_guard")) return true
  return error.cause === undefined ? false : revisionConflict(error.cause)
}

export const layer = Layer.effect(
  WorkspaceStore,
  Effect.gen(function* () {
    const binding = yield* D1Binding
    const db = drizzle(binding)
    const prune = (kind: "tasks" | "notes") =>
      db
        .delete(S.syncEvents)
        .where(
          and(
            eq(S.syncEvents.kind, kind),
            sql`${S.syncEvents.cursor} <= (select ${S.syncSources.cursor} from ${S.syncSources} where ${S.syncSources.kind} = ${kind}) - ${S.retainedEvents}`,
          ),
        )
    /**
     * Web and MCP writes reach a phone as events too. Before a phone first
     * syncs, the source has no row and these statements select nothing.
     */
    const appendEvents = (
      kind: "tasks" | "notes",
      events: ReadonlyArray<unknown>,
      revision: number,
    ): BatchItem<"sqlite">[] => {
      if (events.length === 0) return []
      const where = eq(S.syncSources.kind, kind)
      return [
        ...events.map((event, index) =>
          db.insert(S.syncEvents).select(
            db
              .select({
                kind: S.syncSources.kind,
                cursor: sql<number>`${S.syncSources.cursor} + ${index + 1}`.as(
                  "cursor",
                ),
                actorId: sql<string>`'workspace'`.as("actor_id"),
                commandId: sql<string>`${`workspace-${revision}`}`.as(
                  "command_id",
                ),
                event: sql<string>`${S.storedEvent(event)}`.as("event"),
              })
              .from(S.syncSources)
              .where(where),
          ),
        ),
        db
          .update(S.syncSources)
          .set({ cursor: sql`${S.syncSources.cursor} + ${events.length}` })
          .where(where),
        prune(kind),
      ]
    }
    const decode = <A>(schema: Schema.ConstraintDecoder<A>, value: unknown) =>
      Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(
        value,
      ).pipe(
        Effect.mapError(() => new WorkspaceError({ reason: "corrupt_store" })),
      )
    const revision = Effect.fn("WorkspaceStore.revision")(function* () {
      const [, rows] = yield* Effect.tryPromise({
        try: () =>
          db.batch([
            db.insert(T.workspaceState).values({ id: 1 }).onConflictDoNothing(),
            db
              .select()
              .from(T.workspaceState)
              .where(eq(T.workspaceState.id, 1)),
          ]),
        catch: failed,
      })
      if (rows[0] === undefined)
        return yield* new WorkspaceError({ reason: "corrupt_store" })
      return yield* decode(Catalog.Revision, rows[0].revision)
    })()
    const decodeTask = Effect.fnUntraced(function* ({
      authoredBy,
      handoff,
      ...task
    }: typeof T.tasks.$inferSelect) {
      yield* decode(M.Entry, {
        kind: "task",
        id: task.id,
        revision: task.revision,
        authoredBy,
        handoff,
      })
      const sources = yield* decode(
        Schema.fromJsonString(Todo.Todo.fields.sources),
        task.sources,
      )
      return yield* decode(Todo.Todo, { ...task, sources })
    })
    const decodeNote = Effect.fnUntraced(function* ({
      authoredBy,
      handoff,
      ...note
    }: typeof T.notes.$inferSelect) {
      yield* decode(M.Entry, {
        kind: "note",
        id: note.id,
        revision: note.revision,
        authoredBy,
        handoff,
      })
      return yield* decode(Note.Note, note)
    })
    const scanTasks = Effect.fn("WorkspaceStore.scanTasks")(function* (
      after: string | undefined,
      limit: number,
    ) {
      const rows = yield* Effect.tryPromise({
        try: () =>
          db
            .select()
            .from(T.tasks)
            .where(after === undefined ? undefined : gt(T.tasks.id, after))
            .orderBy(asc(T.tasks.id))
            .limit(limit),
        catch: failed,
      })
      return yield* Effect.forEach(rows, decodeTask)
    })
    const scanNotes = Effect.fn("WorkspaceStore.scanNotes")(function* (
      after: string | undefined,
      limit: number,
    ) {
      const rows = yield* Effect.tryPromise({
        try: () =>
          db
            .select()
            .from(T.notes)
            .where(after === undefined ? undefined : gt(T.notes.id, after))
            .orderBy(asc(T.notes.id))
            .limit(limit),
        catch: failed,
      })
      return yield* Effect.forEach(rows, decodeNote)
    })
    const readRows = Effect.fn("WorkspaceStore.readRows")(function* (
      taskIds: ReadonlyArray<string>,
      noteIds: ReadonlyArray<string>,
    ) {
      const [, states, tasks, notes] = yield* Effect.tryPromise({
        try: () =>
          db.batch([
            db.insert(T.workspaceState).values({ id: 1 }).onConflictDoNothing(),
            db
              .select()
              .from(T.workspaceState)
              .where(eq(T.workspaceState.id, 1)),
            db
              .select()
              .from(T.tasks)
              .where(inArray(T.tasks.id, [...taskIds])),
            db
              .select()
              .from(T.notes)
              .where(inArray(T.notes.id, [...noteIds])),
          ]),
        catch: failed,
      })
      const state = states[0]
      if (state === undefined)
        return yield* new WorkspaceError({ reason: "corrupt_store" })
      const decodedTasks = yield* Effect.forEach(tasks, decodeTask)
      const decodedNotes = yield* Effect.forEach(notes, decodeNote)
      return yield* decode(Workspace, {
        revision: state.revision,
        tasks: decodedTasks,
        notes: decodedNotes,
        catalog: {
          revision: state.catalogRevision,
          projects: [],
          tags: [],
          memberships: [],
          tagAssignments: [],
          relationships: [],
          legacyMappings: [],
        },
      })
    })
    const metadataError = (error: WorkspaceError) =>
      new M.MetadataError({ reason: error.reason })
    const metadataEntry = Effect.fnUntraced(function* (
      row: typeof T.tasks.$inferSelect | typeof T.notes.$inferSelect,
    ) {
      const kind = "sources" in row ? "task" : "note"
      if ("sources" in row)
        yield* decodeTask(row).pipe(Effect.mapError(metadataError))
      else yield* decodeNote(row).pipe(Effect.mapError(metadataError))
      return yield* decode(M.Entry, {
        kind,
        id: row.id,
        revision: row.revision,
        authoredBy: row.authoredBy,
        handoff: row.handoff,
      }).pipe(Effect.mapError(metadataError))
    })
    const metadataRows = async (
      kind: "task" | "note",
      id: string,
    ): Promise<
      Array<typeof T.tasks.$inferSelect | typeof T.notes.$inferSelect>
    > => {
      return await Match.value(kind).pipe(
        Match.when("task", () =>
          db.select().from(T.tasks).where(eq(T.tasks.id, id)),
        ),
        Match.when("note", () =>
          db.select().from(T.notes).where(eq(T.notes.id, id)),
        ),
        Match.exhaustive,
      )
    }
    const metadataGet = Effect.fn("WorkspaceStore.metadataGet")(function* (
      target: M.Target,
    ) {
      const rows = yield* Effect.tryPromise({
        try: () => metadataRows(target.kind, target.id),
        catch: () => new M.MetadataError({ reason: "storage" }),
      })
      const row = rows[0]
      if (row === undefined)
        return yield* new M.MetadataError({ reason: "not_found" })
      return yield* metadataEntry(row)
    })
    const metadataList = Effect.fn("WorkspaceStore.metadataList")(function* (
      input: M.List,
    ) {
      const table = Match.value(input.kind).pipe(
        Match.when("task", () => T.tasks),
        Match.when("note", () => T.notes),
        Match.exhaustive,
      )
      const rows = yield* Effect.tryPromise({
        try: () =>
          db
            .select()
            .from(table)
            .where(
              and(
                input.after === undefined
                  ? undefined
                  : gt(table.id, input.after),
                input.authoredBy === undefined
                  ? undefined
                  : eq(table.authoredBy, input.authoredBy),
                input.handoff === undefined
                  ? undefined
                  : eq(table.handoff, input.handoff),
              ),
            )
            .orderBy(asc(table.id))
            .limit(input.limit + 1),
        catch: () => new M.MetadataError({ reason: "storage" }),
      })
      const entries = yield* Effect.forEach(rows, metadataEntry)
      const page = entries.slice(0, input.limit)
      return {
        entries: page,
        next: entries.length > input.limit ? (page.at(-1)?.id ?? null) : null,
      }
    })
    const metadataSetHandoff = Effect.fn("WorkspaceStore.metadataSetHandoff")(
      function* (input: M.SetHandoff) {
        const state = yield* revision.pipe(Effect.mapError(metadataError))
        const rows = yield* Effect.tryPromise({
          try: () => metadataRows(input.kind, input.id),
          catch: () => new M.MetadataError({ reason: "storage" }),
        })
        const row = rows[0]
        if (row === undefined)
          return yield* new M.MetadataError({ reason: "not_found" })
        const entry = yield* metadataEntry(row)
        if (entry.revision !== input.expectedRevision)
          return yield* new M.MetadataError({ reason: "conflict" })
        if (entry.handoff === input.handoff) return entry
        if (
          entry.revision === Number.MAX_SAFE_INTEGER ||
          state === Number.MAX_SAFE_INTEGER
        )
          return yield* new M.MetadataError({ reason: "capacity" })
        const now = DateTime.toEpochMillis(yield* DateTime.now)
        const table = Match.value(input.kind).pipe(
          Match.when("task", () => T.tasks),
          Match.when("note", () => T.notes),
          Match.exhaustive,
        )
        // The revision bump reaches a phone, or its next edit would conflict.
        const bumped = { revision: entry.revision + 1, updatedAt: now }
        const event =
          "sources" in row
            ? {
                _tag: "Put",
                task: {
                  ...(yield* decodeTask(row).pipe(
                    Effect.mapError(metadataError),
                  )),
                  ...bumped,
                },
              }
            : {
                _tag: "Put",
                note: {
                  ...(yield* decodeNote(row).pipe(
                    Effect.mapError(metadataError),
                  )),
                  ...bumped,
                },
              }
        yield* Effect.tryPromise({
          try: () =>
            db.batch([
              db
                .insert(T.workspaceWriteGuard)
                .select(
                  db
                    .select({
                      id: sql<number>`1`.as("id"),
                      expectedRevision: sql<number>`${state}`.as(
                        "expected_revision",
                      ),
                      actualRevision: T.workspaceState.revision,
                    })
                    .from(T.workspaceState)
                    .where(eq(T.workspaceState.id, 1)),
                )
                .onConflictDoUpdate({
                  target: T.workspaceWriteGuard.id,
                  set: {
                    expectedRevision: sql`excluded.expected_revision`,
                    actualRevision: sql`excluded.actual_revision`,
                  },
                }),
              db
                .update(table)
                .set({
                  handoff: input.handoff,
                  revision: entry.revision + 1,
                  updatedAt: now,
                })
                .where(eq(table.id, input.id)),
              ...appendEvents(
                input.kind === "task" ? "tasks" : "notes",
                [event],
                state + 1,
              ),
              db
                .update(T.workspaceState)
                .set({ revision: state + 1 })
                .where(eq(T.workspaceState.id, 1)),
            ]),
          catch: (error) =>
            new M.MetadataError({
              reason: revisionConflict(error) ? "conflict" : "storage",
            }),
        })
        return {
          ...entry,
          handoff: input.handoff,
          revision: entry.revision + 1,
        }
      },
    )
    const read = Effect.fn("WorkspaceStore.read")(function* () {
      const [
        ,
        states,
        tasks,
        notes,
        projects,
        tags,
        memberships,
        assignments,
        relationships,
        mappings,
      ] = yield* Effect.tryPromise({
        try: () =>
          db.batch([
            db.insert(T.workspaceState).values({ id: 1 }).onConflictDoNothing(),
            db
              .select()
              .from(T.workspaceState)
              .where(eq(T.workspaceState.id, 1)),
            db.select().from(T.tasks).orderBy(asc(T.tasks.id)).limit(500),
            db.select().from(T.notes).orderBy(asc(T.notes.id)).limit(500),
            db.select().from(T.projects).limit(501),
            db.select().from(T.tags).limit(501),
            db.select().from(T.memberships).limit(5001),
            db.select().from(T.tagAssignments).limit(5001),
            db.select().from(T.relationships).limit(5001),
            db.select().from(T.legacyMappings).limit(501),
          ]),
        catch: failed,
      })
      const state = states[0]
      if (state === undefined)
        return yield* new WorkspaceError({ reason: "corrupt_store" })
      const startRevision = yield* decode(Catalog.Revision, state.revision)
      let taskPage = tasks
      while (taskPage.length === 500) {
        const last = taskPage.at(-1)
        if (last === undefined) break
        taskPage = yield* Effect.tryPromise({
          try: () =>
            db
              .select()
              .from(T.tasks)
              .where(gt(T.tasks.id, last.id))
              .orderBy(asc(T.tasks.id))
              .limit(500),
          catch: failed,
        })
        tasks.push(...taskPage)
      }
      let notePage = notes
      while (notePage.length === 500) {
        const last = notePage.at(-1)
        if (last === undefined) break
        notePage = yield* Effect.tryPromise({
          try: () =>
            db
              .select()
              .from(T.notes)
              .where(gt(T.notes.id, last.id))
              .orderBy(asc(T.notes.id))
              .limit(500),
          catch: failed,
        })
        notes.push(...notePage)
      }
      const current = yield* Effect.tryPromise({
        try: () =>
          db.select().from(T.workspaceState).where(eq(T.workspaceState.id, 1)),
        catch: failed,
      })
      const currentRevision = yield* decode(
        Catalog.Revision,
        current[0]?.revision,
      )
      if (currentRevision !== startRevision)
        return yield* new WorkspaceError({ reason: "conflict" })
      const decodedTasks = yield* Effect.forEach(tasks, decodeTask)
      const decodedNotes = yield* Effect.forEach(notes, decodeNote)
      const workspace = yield* decode(Workspace, {
        revision: state.revision,
        tasks: decodedTasks,
        notes: decodedNotes,
        catalog: {
          revision: state.catalogRevision,
          projects,
          tags,
          memberships: memberships.map(
            ({ projectId, entityKind, entityId }) => ({
              projectId,
              entity: { kind: entityKind, id: entityId },
            }),
          ),
          tagAssignments: assignments.map(
            ({ tagId, entityKind, entityId }) => ({
              tagId,
              entity: { kind: entityKind, id: entityId },
            }),
          ),
          relationships: relationships.map(
            ({ kind, fromKind, fromId, toKind, toId }) => ({
              kind,
              from: { kind: fromKind, id: fromId },
              to: { kind: toKind, id: toId },
            }),
          ),
          legacyMappings: mappings,
        },
      })
      if (
        !Graph.validSnapshot(
          workspace.catalog,
          workspace.notes,
          workspace.tasks,
        )
      )
        return yield* new WorkspaceError({ reason: "corrupt_store" })
      return { ...workspace, catalog: Graph.ordered(workspace.catalog) }
    })()
    const commit = Effect.fn("WorkspaceStore.commit")(function* (
      before: Workspace,
      candidate: Workspace,
      capture?: {
        readonly kind: "task" | "note"
        readonly id: string
        readonly metadata: M.Capture
      },
      sync?: SyncCommit,
    ) {
      const after = yield* decode(Workspace, candidate)
      if (!Graph.validSnapshot(after.catalog, after.notes, after.tasks))
        return yield* new WorkspaceError({ reason: "corrupt_store" })
      if (before.revision === Number.MAX_SAFE_INTEGER)
        return yield* new WorkspaceError({ reason: "capacity" })
      const statements: BatchItem<"sqlite">[] = []
      const tasks = changed(before.tasks, after.tasks, (value) => value.id)
      for (const value of tasks.put) {
        const row = {
          ...value,
          sources: JSON.stringify(value.sources),
        }
        statements.push(
          db
            .insert(T.tasks)
            .values(
              capture?.kind === "task" && capture.id === value.id
                ? { ...row, ...capture.metadata }
                : row,
            )
            .onConflictDoUpdate({ target: T.tasks.id, set: row }),
        )
      }
      for (const value of tasks.remove)
        statements.push(db.delete(T.tasks).where(eq(T.tasks.id, value.id)))
      const notes = changed(before.notes, after.notes, (value) => value.id)
      for (const value of notes.put) {
        const row = value
        statements.push(
          db
            .insert(T.notes)
            .values(
              capture?.kind === "note" && capture.id === row.id
                ? { ...row, ...capture.metadata }
                : row,
            )
            .onConflictDoUpdate({ target: T.notes.id, set: row }),
        )
      }
      for (const value of notes.remove)
        statements.push(db.delete(T.notes).where(eq(T.notes.id, value.id)))
      const projects = changed(
        before.catalog.projects,
        after.catalog.projects,
        (value) => value.id,
      )
      for (const row of projects.put)
        statements.push(
          db
            .insert(T.projects)
            .values(row)
            .onConflictDoUpdate({ target: T.projects.id, set: row }),
        )
      const tags = changed(
        before.catalog.tags,
        after.catalog.tags,
        (value) => value.id,
      )
      for (const row of tags.put)
        statements.push(
          db
            .insert(T.tags)
            .values(row)
            .onConflictDoUpdate({ target: T.tags.id, set: row }),
        )
      const memberships = changed(
        before.catalog.memberships,
        after.catalog.memberships,
        (value) => `${value.projectId}/${value.entity.kind}:${value.entity.id}`,
      )
      for (const value of memberships.put)
        statements.push(
          db.insert(T.memberships).values({
            projectId: value.projectId,
            entityKind: value.entity.kind,
            entityId: value.entity.id,
          }),
        )
      for (const value of memberships.remove)
        statements.push(
          db
            .delete(T.memberships)
            .where(
              and(
                eq(T.memberships.projectId, value.projectId),
                eq(T.memberships.entityKind, value.entity.kind),
                eq(T.memberships.entityId, value.entity.id),
              ),
            ),
        )
      const assignments = changed(
        before.catalog.tagAssignments,
        after.catalog.tagAssignments,
        (value) => `${value.tagId}/${value.entity.kind}:${value.entity.id}`,
      )
      for (const value of assignments.put)
        statements.push(
          db.insert(T.tagAssignments).values({
            tagId: value.tagId,
            entityKind: value.entity.kind,
            entityId: value.entity.id,
          }),
        )
      for (const value of assignments.remove)
        statements.push(
          db
            .delete(T.tagAssignments)
            .where(
              and(
                eq(T.tagAssignments.tagId, value.tagId),
                eq(T.tagAssignments.entityKind, value.entity.kind),
                eq(T.tagAssignments.entityId, value.entity.id),
              ),
            ),
        )
      const relationships = changed(
        before.catalog.relationships,
        after.catalog.relationships,
        (value) =>
          `${value.kind}/${value.from.kind}:${value.from.id}/${value.to.kind}:${value.to.id}`,
      )
      for (const value of relationships.put)
        statements.push(
          db.insert(T.relationships).values({
            kind: value.kind,
            fromKind: value.from.kind,
            fromId: value.from.id,
            toKind: value.to.kind,
            toId: value.to.id,
          }),
        )
      for (const value of relationships.remove)
        statements.push(
          db
            .delete(T.relationships)
            .where(
              and(
                eq(T.relationships.kind, value.kind),
                eq(T.relationships.fromKind, value.from.kind),
                eq(T.relationships.fromId, value.from.id),
                eq(T.relationships.toKind, value.to.kind),
                eq(T.relationships.toId, value.to.id),
              ),
            ),
        )
      const mappings = changed(
        before.catalog.legacyMappings,
        after.catalog.legacyMappings,
        (value) => value.label,
      )
      for (const row of mappings.put)
        statements.push(
          db
            .insert(T.legacyMappings)
            .values(row)
            .onConflictDoUpdate({ target: T.legacyMappings.label, set: row }),
        )
      for (const value of mappings.remove)
        statements.push(
          db
            .delete(T.legacyMappings)
            .where(eq(T.legacyMappings.label, value.label)),
        )
      for (const value of projects.remove)
        statements.push(
          db.delete(T.projects).where(eq(T.projects.id, value.id)),
        )
      for (const value of tags.remove)
        statements.push(db.delete(T.tags).where(eq(T.tags.id, value.id)))
      const sources = [
        {
          kind: "tasks",
          events: [
            ...tasks.put.map((task) => ({ _tag: "Put", task })),
            ...tasks.remove.map(({ id }) => ({ _tag: "Removed", id })),
          ],
        },
        {
          kind: "notes",
          events: [
            ...notes.put.map((note) => ({ _tag: "Put", note })),
            ...notes.remove.map(({ id }) => ({ _tag: "Removed", id })),
          ],
        },
      ] as const
      for (const source of sources) {
        if (sync?.kind !== source.kind) {
          statements.push(
            ...appendEvents(source.kind, source.events, before.revision + 1),
          )
          continue
        }
        for (const event of sync.events)
          statements.push(
            db.insert(S.syncEvents).values({ kind: source.kind, ...event }),
          )
        statements.push(
          db.insert(S.syncReceipts).values({
            kind: source.kind,
            ...sync.receipt,
          }),
          db
            .update(S.syncSources)
            .set({ cursor: sync.cursor })
            .where(eq(S.syncSources.kind, source.kind)),
          prune(source.kind),
        )
      }
      yield* Effect.tryPromise({
        try: () =>
          db.batch([
            db
              .insert(T.workspaceWriteGuard)
              .select(
                db
                  .select({
                    id: sql<number>`1`.as("id"),
                    expectedRevision: sql<number>`${before.revision}`.as(
                      "expected_revision",
                    ),
                    actualRevision: T.workspaceState.revision,
                  })
                  .from(T.workspaceState)
                  .where(eq(T.workspaceState.id, 1)),
              )
              .onConflictDoUpdate({
                target: T.workspaceWriteGuard.id,
                set: {
                  expectedRevision: sql`excluded.expected_revision`,
                  actualRevision: sql`excluded.actual_revision`,
                },
              }),
            ...statements,
            db
              .update(T.workspaceState)
              .set({
                revision: before.revision + 1,
                catalogRevision: after.catalog.revision,
              })
              .where(eq(T.workspaceState.id, 1)),
          ]),
        catch: (error) =>
          new WorkspaceError({
            reason: revisionConflict(error) ? "conflict" : "storage",
          }),
      })
    })
    return WorkspaceStore.of({
      read,
      revision,
      readRows,
      metadataGet,
      metadataList,
      metadataSetHandoff,
      scanTasks,
      scanNotes,
      commit,
    })
  }),
)
