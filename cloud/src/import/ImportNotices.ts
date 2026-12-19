import { and, eq, inArray, or, sql, type SQL } from "drizzle-orm"
import type { BatchItem } from "drizzle-orm/batch"
import { drizzle } from "drizzle-orm/d1"
import { Context, Effect, Layer } from "effect"
import { guards } from "../execution/Tables.ts"
import * as M from "../persistence/Model.ts"
import { decodeNoticeRecord, Notice } from "../persistence/Notices.ts"
import { noticeRecords } from "../persistence/schema.ts"
import { D1Binding } from "../storage/D1.ts"
import { ImportInvalid } from "./Envelope.ts"
import { importOwnedSql } from "./Gate.ts"
import { sha256, type ImportPlan } from "./Plan.ts"
import { sourceReceipts } from "./execution-schema.ts"

interface NoticeChange {
  readonly allowed: SQL
  readonly receipt: typeof sourceReceipts.$inferInsert
  readonly values: typeof noticeRecords.$inferInsert
}

export class NoticeImportTargets extends Context.Service<
  NoticeImportTargets,
  {
    readonly prepare: (
      plan: ImportPlan,
      start: number,
      end: number,
    ) => Effect.Effect<void, ImportInvalid>
    readonly apply: (
      plan: ImportPlan,
      start: number,
      end: number,
    ) => Effect.Effect<void, ImportInvalid>
  }
>()("chad/cloud/import/NoticeImportTargets") {}

export const noticeTargets = Layer.effect(
  NoticeImportTargets,
  Effect.gen(function* () {
    const db = drizzle(yield* D1Binding)
    const safe = <A, E>(effect: Effect.Effect<A, E>) =>
      effect.pipe(
        Effect.mapError(() => new ImportInvalid({ reason: "Conflict" })),
      )
    const query = <A>(run: () => Promise<A>) =>
      Effect.tryPromise({
        try: run,
        catch: () => new ImportInvalid({ reason: "Conflict" }),
      })
    const page = Effect.fnUntraced(function* (
      plan: ImportPlan,
      start: number,
      end: number,
      requireExisting = false,
    ) {
      if (start < 0 || end < start || end - start > 32)
        return yield* new ImportInvalid({ reason: "Limit" })
      const result: Array<NoticeChange> = []
      for (const source of plan.source.notices.slice(start, end)) {
        const matches =
          plan.settings.notices?.filter((entry) => entry.key === source.key) ??
          []
        const assignment = matches[0]
        if (matches.length !== 1 || !assignment)
          return yield* new ImportInvalid({ reason: "Blocked" })
        const reconciled = plan.settings.reconciliations?.find(
          (entry) => entry.table === "notices" && entry.key === source.key,
        )
        if (source.holds === 1 && source.delivered !== 1 && !reconciled) {
          return yield* new ImportInvalid({ reason: "Blocked" })
        }
        const target = {
          connectionId: assignment.connectionId,
          threadId: assignment.threadId,
          direct: assignment.direct,
        }
        const text =
          source.text === null || source.text.length === 0
            ? source.key
            : source.text
        const delivered = reconciled?.disposition === "confirmed-completed"
        const cancelled = reconciled?.disposition === "confirmed-cancelled"
        const connector = plan.settings.connectors?.find(
          (entry) =>
            entry.connectionId === assignment.connectionId &&
            entry.machineId === assignment.machineId,
        )
        const legacyMatches =
          plan.settings.connector?.connectionId === assignment.connectionId &&
          plan.settings.connector.machineId === assignment.machineId
        const connectorId =
          connector?.connectorId ??
          (legacyMatches ? plan.settings.connector?.connectorId : undefined) ??
          assignment.machineId
        const allowed = sql`EXISTS (
          SELECT 1 FROM execution_machines WHERE machine_id = ${assignment.machineId} AND revoked = 0
        ) AND EXISTS (
          SELECT 1 FROM persistence_connection_owners WHERE workspace_id = ${plan.settings.workspaceId}
          AND connection_id = ${assignment.connectionId} AND connector_id = ${connectorId}
        ) AND EXISTS (
          SELECT 1 FROM connection_policies WHERE workspace_id = ${plan.settings.workspaceId}
          AND connection_id = ${assignment.connectionId}
        )`
        const reservationId = yield* sha256(
          JSON.stringify([plan.planDigest, "notices", source.key]),
        )
        const record = yield* safe(
          M.decode(Notice, {
            scope: {
              _tag: "Machine",
              workspaceId: plan.settings.workspaceId,
              machineId: assignment.machineId,
            },
            key: source.key,
            revision: 1,
            generation: 1,
            holds: source.holds === 1 && !cancelled,
            recordedAt: source.recorded_at,
            lastSentAt: source.last_sent_at,
            text,
            target,
            attempts: delivered ? 1 : 0,
            delivery: delivered
              ? {
                  _tag: "Observed",
                  reservationId,
                  text,
                  target,
                  result: "Delivered",
                  evidence: `import:${plan.planDigest}`,
                  ...(source.last_sent_at === null
                    ? { historicalTimestampUnknown: true }
                    : {}),
                }
              : { _tag: "Suppressed", reason: "recorded" },
          }),
        )
        const serialized = yield* safe(M.encode(record))
        const receipt = {
          workspaceId: plan.settings.workspaceId,
          kind: "notices",
          sourceKey: source.key,
          importId: plan.settings.importId,
          planDigest: plan.planDigest,
          sessionId: null,
          turnId: null,
          value: yield* M.encode({
            source,
            assignment,
            reconciliation: reconciled ?? null,
          }).pipe(
            Effect.mapError(() => new ImportInvalid({ reason: "Limit" })),
          ),
        }
        const values = {
          workspaceId: plan.settings.workspaceId,
          scopeKind: "Machine",
          scopeOwner: assignment.machineId,
          key: source.key,
          connectionId: assignment.connectionId,
          phase: delivered ? "Delivered" : "Suppressed",
          revision: 1,
          record: serialized,
        }
        yield* safe(decodeNoticeRecord(values))
        result.push({
          allowed,
          receipt,
          values,
        })
      }
      if (result.length === 0) return result
      for (let offset = 0; offset < result.length; offset += 8) {
        const allowed = sql.join(
          result.slice(offset, offset + 8).map((entry) => entry.allowed),
          sql` AND `,
        )
        const authorized = yield* query(() =>
          db.all(sql`SELECT 1 AS valid WHERE ${allowed}`),
        )
        if (authorized.length !== 1)
          return yield* new ImportInvalid({ reason: "Blocked" })
      }
      const existingNotices = yield* query(() =>
        db
          .select()
          .from(noticeRecords)
          .where(
            and(
              eq(noticeRecords.workspaceId, plan.settings.workspaceId),
              eq(noticeRecords.scopeKind, "Machine"),
              or(
                ...result.map((entry) =>
                  and(
                    eq(noticeRecords.scopeOwner, entry.values.scopeOwner),
                    eq(noticeRecords.key, entry.values.key),
                  ),
                ),
              ),
            ),
          )
          .limit(result.length + 1),
      )
      const existingReceipts = yield* query(() =>
        db
          .select()
          .from(sourceReceipts)
          .where(
            and(
              eq(sourceReceipts.workspaceId, plan.settings.workspaceId),
              eq(sourceReceipts.kind, "notices"),
              inArray(
                sourceReceipts.sourceKey,
                result.map((entry) => entry.receipt.sourceKey),
              ),
            ),
          )
          .limit(result.length + 1),
      )
      for (const entry of result) {
        const previous = existingNotices.find(
          (row) =>
            row.scopeOwner === entry.values.scopeOwner &&
            row.key === entry.values.key,
        )
        if (previous) yield* safe(decodeNoticeRecord(previous))
        if (
          previous &&
          (previous.record !== entry.values.record ||
            previous.connectionId !== entry.values.connectionId ||
            previous.phase !== entry.values.phase ||
            previous.revision !== entry.values.revision)
        )
          return yield* new ImportInvalid({ reason: "Conflict" })
        const receipt = existingReceipts.find(
          (row) => row.sourceKey === entry.receipt.sourceKey,
        )
        if (requireExisting && (!previous || !receipt)) {
          return yield* new ImportInvalid({ reason: "Conflict" })
        }
        if (
          receipt &&
          (receipt.importId !== entry.receipt.importId ||
            receipt.planDigest !== entry.receipt.planDigest ||
            receipt.value !== entry.receipt.value ||
            receipt.sessionId !== null ||
            receipt.turnId !== null)
        )
          return yield* new ImportInvalid({ reason: "Conflict" })
      }
      return result
    })
    return NoticeImportTargets.of({
      prepare: Effect.fnUntraced(function* (plan, start, end) {
        yield* page(plan, start, end)
      }),
      apply: Effect.fnUntraced(function* (plan, start, end) {
        const rows = yield* page(plan, start, end)
        if (rows.length === 0) return
        const identity = {
          ...plan.settings,
          sourceDigest: plan.sourceDigest,
          planDigest: plan.planDigest,
        }
        const authorization: BatchItem<"sqlite">[] = []
        for (let offset = 0; offset < rows.length; offset += 8) {
          authorization.push(
            db.insert(guards).values({
              key: 5,
              valid: sql`CASE WHEN ${importOwnedSql(identity)} AND (${sql.join(
                rows.slice(offset, offset + 8).map((row) => row.allowed),
                sql` AND `,
              )}) THEN 1 ELSE 0 END`,
            }),
            db.delete(guards).where(eq(guards.key, 5)),
          )
        }
        const firstGuard = authorization[0]
        if (!firstGuard) return yield* new ImportInvalid({ reason: "Conflict" })
        yield* query(() =>
          db.batch([
            firstGuard,
            ...authorization.slice(1),
            ...rows.flatMap((row) => [
              db.insert(noticeRecords).values(row.values).onConflictDoNothing(),
              db
                .insert(sourceReceipts)
                .values(row.receipt)
                .onConflictDoNothing(),
            ]),
          ]),
        )
        yield* page(plan, start, end, true)
      }),
    })
  }),
)
