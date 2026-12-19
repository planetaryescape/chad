import { and, eq, sql } from "drizzle-orm"
import type { BatchItem } from "drizzle-orm/batch"
import { drizzle } from "drizzle-orm/d1"
import { Effect, Layer, Schema } from "effect"
import { D1Binding } from "../storage/D1.ts"
import * as Graph from "./CatalogGraph.ts"
import * as T from "./schema.ts"
import * as Todo from "./TodoModel.ts"
import { Workspace, WorkspaceError, WorkspaceStore } from "./WorkspaceStore.ts"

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
    const decode = <A>(schema: Schema.ConstraintDecoder<A>, value: unknown) =>
      Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(
        value,
      ).pipe(
        Effect.mapError(() => new WorkspaceError({ reason: "corrupt_store" })),
      )
    const read = Effect.gen(function* () {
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
            db.select().from(T.tasks).limit(501),
            db.select().from(T.notes).limit(501),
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
      const decodedTasks = yield* Effect.forEach(tasks, (task) =>
        decode(
          Schema.fromJsonString(Todo.Todo.fields.sources),
          task.sources,
        ).pipe(Effect.map((sources) => ({ ...task, sources }))),
      )
      const workspace = yield* decode(Workspace, {
        revision: state.revision,
        tasks: decodedTasks,
        notes,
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
    })
    const commit = Effect.fn("WorkspaceStore.commit")(function* (
      before: Workspace,
      candidate: Workspace,
    ) {
      const after = yield* decode(Workspace, candidate)
      if (!Graph.validSnapshot(after.catalog, after.notes, after.tasks))
        return yield* new WorkspaceError({ reason: "corrupt_store" })
      if (before.revision === Number.MAX_SAFE_INTEGER)
        return yield* new WorkspaceError({ reason: "capacity" })
      const statements: BatchItem<"sqlite">[] = []
      const tasks = changed(before.tasks, after.tasks, (value) => value.id)
      for (const value of tasks.put) {
        const row = { ...value, sources: JSON.stringify(value.sources) }
        statements.push(
          db
            .insert(T.tasks)
            .values(row)
            .onConflictDoUpdate({ target: T.tasks.id, set: row }),
        )
      }
      for (const value of tasks.remove)
        statements.push(db.delete(T.tasks).where(eq(T.tasks.id, value.id)))
      const notes = changed(before.notes, after.notes, (value) => value.id)
      for (const row of notes.put)
        statements.push(
          db
            .insert(T.notes)
            .values(row)
            .onConflictDoUpdate({ target: T.notes.id, set: row }),
        )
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
    return WorkspaceStore.of({ read, commit })
  }),
)
