import { eq, sql } from "drizzle-orm"
import type { BatchItem } from "drizzle-orm/batch"
import { drizzle } from "drizzle-orm/d1"
import { Context, Effect, Layer, Schema } from "effect"
import { guards } from "../execution/Tables.ts"
import { D1Binding } from "../storage/D1.ts"
import * as T from "../workspace/schema.ts"
import * as M from "../workspace/MetadataModel.ts"
import * as Todo from "../workspace/TodoModel.ts"
import * as Note from "../workspace/Note.ts"
import { ImportInvalid } from "./Envelope.ts"
import { importOwnedSql } from "./Gate.ts"
import type { ImportPlan } from "./Plan.ts"

const taskRow = Schema.Struct({
  ...Todo.Todo.fields,
  sources: Schema.String,
  authoredBy: M.AuthoredBy,
  handoff: M.Handoff,
})
const noteRow = Schema.Struct({
  ...Note.Note.fields,
  authoredBy: M.AuthoredBy,
  handoff: M.Handoff,
})

export const workspaceTargetCount = (plan: ImportPlan) => {
  const state = plan.workspace
  if (!state) return 0
  return (
    1 +
    state.tasks.length +
    state.notes.length +
    state.catalog.projects.length +
    state.catalog.tags.length +
    state.catalog.memberships.length +
    state.catalog.tagAssignments.length +
    state.catalog.relationships.length +
    state.catalog.legacyMappings.length
  )
}

export class WorkspaceImportTargets extends Context.Service<
  WorkspaceImportTargets,
  {
    readonly prepare: (plan: ImportPlan) => Effect.Effect<void, ImportInvalid>
    readonly apply: (
      plan: ImportPlan,
      start: number,
      end: number,
    ) => Effect.Effect<void, ImportInvalid>
  }
>()("chad/cloud/import/WorkspaceImportTargets") {}

export const workspaceTargets = Layer.effect(
  WorkspaceImportTargets,
  Effect.gen(function* () {
    const db = drizzle(yield* D1Binding)
    const query = <A>(run: () => Promise<A>) =>
      Effect.tryPromise({
        try: run,
        catch: () => new ImportInvalid({ reason: "Conflict" }),
      })
    const entries = (plan: ImportPlan) => {
      if (!plan.workspace) return []
      const state = plan.workspace
      return [
        ...state.catalog.projects.map((row) =>
          db.insert(T.projects).values(row).onConflictDoNothing(),
        ),
        ...state.catalog.tags.map((row) =>
          db.insert(T.tags).values(row).onConflictDoNothing(),
        ),
        ...state.tasks.map((row) =>
          db
            .insert(T.tasks)
            .values({ ...row, sources: JSON.stringify(row.sources) })
            .onConflictDoNothing(),
        ),
        ...state.notes.map((row) =>
          db.insert(T.notes).values(row).onConflictDoNothing(),
        ),
        ...state.catalog.memberships.map((row) =>
          db
            .insert(T.memberships)
            .values({
              projectId: row.projectId,
              entityKind: row.entity.kind,
              entityId: row.entity.id,
            })
            .onConflictDoNothing(),
        ),
        ...state.catalog.tagAssignments.map((row) =>
          db
            .insert(T.tagAssignments)
            .values({
              tagId: row.tagId,
              entityKind: row.entity.kind,
              entityId: row.entity.id,
            })
            .onConflictDoNothing(),
        ),
        ...state.catalog.relationships.map((row) =>
          db
            .insert(T.relationships)
            .values({
              kind: row.kind,
              fromKind: row.from.kind,
              fromId: row.from.id,
              toKind: row.to.kind,
              toId: row.to.id,
            })
            .onConflictDoNothing(),
        ),
        ...state.catalog.legacyMappings.map((row) =>
          db.insert(T.legacyMappings).values(row).onConflictDoNothing(),
        ),
        db
          .insert(T.workspaceState)
          .values({
            id: 1,
            revision: 2,
            catalogRevision: state.catalog.revision,
          })
          .onConflictDoUpdate({
            target: T.workspaceState.id,
            set: { revision: 2, catalogRevision: state.catalog.revision },
          }),
      ]
    }
    const verify = Effect.fnUntraced(function* (
      plan: ImportPlan,
      complete: boolean,
    ) {
      if (!plan.workspace) return
      const state = plan.workspace
      const expected = [
        state.catalog.projects,
        state.catalog.tags,
        state.tasks.map((row) => ({
          ...row,
          sources: JSON.stringify(row.sources),
        })),
        state.notes,
        state.catalog.memberships.map((row) => ({
          projectId: row.projectId,
          entityKind: row.entity.kind,
          entityId: row.entity.id,
        })),
        state.catalog.tagAssignments.map((row) => ({
          tagId: row.tagId,
          entityKind: row.entity.kind,
          entityId: row.entity.id,
        })),
        state.catalog.relationships.map((row) => ({
          kind: row.kind,
          fromKind: row.from.kind,
          fromId: row.from.id,
          toKind: row.to.kind,
          toId: row.to.id,
        })),
        state.catalog.legacyMappings,
      ]
      const tables = [
        T.projects,
        T.tags,
        T.tasks,
        T.notes,
        T.memberships,
        T.tagAssignments,
        T.relationships,
        T.legacyMappings,
      ]
      const canonical = (row: object) =>
        JSON.stringify(
          Object.entries(row).sort(([a], [b]) => a.localeCompare(b)),
        )
      for (const [index, table] of tables.entries()) {
        const source = expected[index]
        if (!source) return yield* new ImportInvalid({ reason: "Conflict" })
        const rows = yield* query(() =>
          db
            .select()
            .from(table)
            .limit(source.length + 1),
        )
        const values = new Set(source.map(canonical))
        let projected: ReadonlyArray<object> = rows
        if (index === 2 || index === 3) {
          projected = yield* Effect.forEach(rows, (row) =>
            Schema.decodeUnknownEffect(index === 2 ? taskRow : noteRow)(
              row,
            ).pipe(
              Effect.map(
                ({ authoredBy: _author, handoff: _handoff, ...value }) => value,
              ),
              Effect.mapError(() => new ImportInvalid({ reason: "Conflict" })),
            ),
          )
        }
        if (
          (complete && rows.length !== source.length) ||
          projected.some((row) => !values.has(canonical(row)))
        ) {
          return yield* new ImportInvalid({ reason: "Conflict" })
        }
      }
      const current = yield* query(() =>
        db.select().from(T.workspaceState).where(eq(T.workspaceState.id, 1)),
      )
      if (
        current.some(
          (row) =>
            !(
              (row.revision === 1 && row.catalogRevision === 1) ||
              (row.revision === 2 &&
                row.catalogRevision === state.catalog.revision)
            ),
        )
      ) {
        return yield* new ImportInvalid({ reason: "Conflict" })
      }
      if (
        complete &&
        (current.length !== 1 ||
          current[0]?.revision !== 2 ||
          current[0].catalogRevision !== state.catalog.revision)
      ) {
        return yield* new ImportInvalid({ reason: "Conflict" })
      }
    })
    return WorkspaceImportTargets.of({
      prepare: (plan) => verify(plan, false),
      apply: Effect.fnUntraced(function* (plan, start, end) {
        if (start < 0 || end < start || end - start > 32)
          return yield* new ImportInvalid({ reason: "Limit" })
        const statements: BatchItem<"sqlite">[] = entries(plan).slice(
          start,
          end,
        )
        if (statements.length === 0) return
        yield* verify(plan, false)
        const identity = {
          ...plan.settings,
          sourceDigest: plan.sourceDigest,
          planDigest: plan.planDigest,
        }
        yield* query(() =>
          db.batch([
            db.insert(guards).values({
              key: 4,
              valid: sql`CASE WHEN ${importOwnedSql(identity)} THEN 1 ELSE 0 END`,
            }),
            db.delete(guards).where(eq(guards.key, 4)),
            ...statements,
          ]),
        )
        if (end >= workspaceTargetCount(plan)) yield* verify(plan, true)
      }),
    })
  }),
)
