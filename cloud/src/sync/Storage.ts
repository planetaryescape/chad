import {
  type SourceTransaction,
  SourceStorage,
  StorageError,
  type StoredHead,
} from "@yielded/sync/server"
import { and, asc, eq, gt, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Effect, Layer, Schema } from "effect"
import { D1Binding } from "../storage/D1.ts"
import * as W from "../workspace/schema.ts"
import {
  type Workspace,
  type WorkspaceError,
  WorkspaceStore,
} from "../workspace/WorkspaceStore.ts"
import { type Kind, Notes, Tasks } from "./Contract.ts"
import * as S from "./schema.ts"

/** Reads every row of one kind, page by page. */
export const scan = Effect.fnUntraced(function* <A, E>(
  read: (
    after: string | undefined,
    limit: number,
  ) => Effect.Effect<ReadonlyArray<A & { readonly id: string }>, E>,
) {
  const rows: Array<A> = []
  let after: string | undefined
  while (true) {
    const page = yield* read(after, 500)
    rows.push(...page)
    if (page.length < 500) return rows
    after = page.at(-1)?.id
  }
})

const failure = (message: string) => (cause: unknown) =>
  new StorageError({ message, cause })

/**
 * One sync source over the workspace's D1 rows. The rows stay the truth: the
 * source state is read from them, and a commit writes only the rows it changed,
 * with its events and receipt, through the workspace store's guarded batch.
 */
export const layer = (kind: Kind) =>
  Layer.effect(
    SourceStorage,
    Effect.gen(function* () {
      const db = drizzle(yield* D1Binding)
      const store = yield* WorkspaceStore
      const Snapshot =
        kind === "tasks" ? Tasks.spec.snapshot : Notes.spec.snapshot
      const query = <A>(message: string, run: () => Promise<A>) =>
        Effect.tryPromise({ try: run, catch: failure(message) })
      const all: Effect.Effect<
        ReadonlyArray<unknown>,
        WorkspaceError
      > = kind === "tasks" ? scan(store.scanTasks) : scan(store.scanNotes)
      const rows = all.pipe(
        Effect.mapError(failure("Workspace rows unavailable")),
      )
      return SourceStorage.of({
        transaction: (body) =>
          Effect.suspend(() => {
            // Each request opens its own transaction, so this view is per turn.
            let base: Workspace | undefined
            let source: typeof S.syncSources.$inferSelect | undefined
            let current: ReadonlyArray<unknown> = []
            const tx: SourceTransaction = {
              readHead: Effect.gen(function* () {
                base = yield* store
                  .readRows([], [])
                  .pipe(Effect.mapError(failure("Workspace unavailable")))
                ;[source] = yield* query("Source unavailable", () =>
                  db
                    .select()
                    .from(S.syncSources)
                    .where(eq(S.syncSources.kind, kind)),
                )
                if (source === undefined) return undefined
                current = yield* rows
                // Every write that moves the cursor also moves the revision,
                // so an unchanged revision means the rows match the cursor.
                const revision = yield* store.revision.pipe(
                  Effect.mapError(failure("Workspace unavailable")),
                )
                if (revision !== base.revision)
                  return yield* new StorageError({
                    message: "Workspace changed while reading",
                  })
                return {
                  address: { kind, id: "personal" },
                  schemaVersion: source.schemaVersion,
                  position: {
                    sourceAuthorityGeneration: source.generation,
                    cursor: source.cursor,
                  },
                  state: {
                    $source:
                      kind === "tasks"
                        ? { tasks: current }
                        : { notes: current },
                  } as StoredHead["state"],
                  stateVersions: JSON.parse(source.stateVersions),
                } satisfies StoredHead
              }),
              initialize: (head) =>
                Effect.gen(function* () {
                  if (base === undefined)
                    return yield* new StorageError({ message: "Head not read" })
                  const revision = base.revision
                  // The initial state came from rows read after `base`; the
                  // guard fails the insert if any write landed since.
                  yield* query("Source initialization failed", () =>
                    db.batch([
                      db
                        .insert(W.workspaceWriteGuard)
                        .select(
                          db
                            .select({
                              id: sql<number>`1`.as("id"),
                              expectedRevision: sql<number>`${revision}`.as(
                                "expected_revision",
                              ),
                              actualRevision: W.workspaceState.revision,
                            })
                            .from(W.workspaceState)
                            .where(eq(W.workspaceState.id, 1)),
                        )
                        .onConflictDoUpdate({
                          target: W.workspaceWriteGuard.id,
                          set: {
                            expectedRevision: sql`excluded.expected_revision`,
                            actualRevision: sql`excluded.actual_revision`,
                          },
                        }),
                      db.insert(S.syncSources).values({
                        kind,
                        generation: head.position.sourceAuthorityGeneration,
                        cursor: head.position.cursor,
                        schemaVersion: head.schemaVersion,
                        stateVersions: JSON.stringify(head.stateVersions ?? {}),
                      }),
                    ]),
                  )
                }),
              readReceipt: (identity) =>
                Effect.gen(function* () {
                  const [row] = yield* query("Receipt unavailable", () =>
                    db
                      .select()
                      .from(S.syncReceipts)
                      .where(
                        and(
                          eq(S.syncReceipts.kind, kind),
                          eq(S.syncReceipts.actorId, identity.actorId),
                          eq(S.syncReceipts.commandId, identity.commandId),
                        ),
                      ),
                  )
                  if (
                    row === undefined ||
                    (identity.sourceAuthorityGeneration !== null &&
                      identity.sourceAuthorityGeneration !== row.generation)
                  )
                    return undefined
                  return {
                    actorId: row.actorId,
                    commandId: row.commandId,
                    sourceAuthorityGeneration: row.generation,
                    fingerprint: row.fingerprint,
                    command: JSON.parse(row.command),
                    outcome: JSON.parse(row.outcome),
                  }
                }),
              readEvents: (after, limit) =>
                Effect.gen(function* () {
                  if (
                    source === undefined ||
                    after.sourceAuthorityGeneration !== source.generation
                  )
                    return []
                  const generation = source.generation
                  const events = yield* query("Events unavailable", () =>
                    db
                      .select()
                      .from(S.syncEvents)
                      .where(
                        and(
                          eq(S.syncEvents.kind, kind),
                          gt(S.syncEvents.cursor, after.cursor),
                        ),
                      )
                      .orderBy(asc(S.syncEvents.cursor))
                      .limit(limit),
                  )
                  return events.map((row) => ({
                    position: {
                      sourceAuthorityGeneration: generation,
                      cursor: row.cursor,
                    },
                    command: { actorId: row.actorId, commandId: row.commandId },
                    event: JSON.parse(row.event),
                  }))
                }),
              commit: (plan) =>
                Effect.gen(function* () {
                  if (
                    base === undefined ||
                    source === undefined ||
                    plan.expected.cursor !== source.cursor
                  )
                    return yield* new StorageError({ message: "Stale head" })
                  const receipt = {
                    actorId: plan.receipt.actorId,
                    commandId: plan.receipt.commandId,
                    generation: plan.receipt.sourceAuthorityGeneration,
                    fingerprint: plan.receipt.fingerprint,
                    command: JSON.stringify(plan.receipt.command),
                    outcome: JSON.stringify(plan.receipt.outcome),
                  }
                  if (plan.events.length === 0) {
                    yield* query("Receipt write failed", () =>
                      db.insert(S.syncReceipts).values({ kind, ...receipt }),
                    )
                    return
                  }
                  const { $source: next } = yield* Schema.decodeUnknownEffect(
                    Schema.Struct({ $source: Snapshot }),
                  )(plan.head.state).pipe(
                    Effect.mapError(failure("Invalid source state")),
                  )
                  const before: Workspace =
                    kind === "tasks"
                      ? { ...base, tasks: current as Workspace["tasks"] }
                      : { ...base, notes: current as Workspace["notes"] }
                  const after: Workspace = { ...base, ...next }
                  const known = new Set(
                    (kind === "tasks" ? before.tasks : before.notes).map(
                      (row) => row.id,
                    ),
                  )
                  const added = (
                    kind === "tasks" ? after.tasks : after.notes
                  ).filter((row) => !known.has(row.id))
                  yield* store
                    .commit(
                      before,
                      after,
                      added.length === 1 && added[0] !== undefined
                        ? {
                            kind: kind === "tasks" ? "task" : "note",
                            id: added[0].id,
                            // The phone app is the one sync client; a person typed it.
                            metadata: { authoredBy: "human" },
                          }
                        : undefined,
                      {
                        kind,
                        cursor: plan.head.position.cursor,
                        events: plan.events.map((event) => ({
                          cursor: event.position.cursor,
                          actorId: event.command.actorId,
                          commandId: event.command.commandId,
                          event: JSON.stringify(event.event),
                        })),
                        receipt,
                      },
                    )
                    .pipe(Effect.mapError(failure("Workspace commit failed")))
                }),
            }
            return body(tx)
          }),
      })
    }),
  )
