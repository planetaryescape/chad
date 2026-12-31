import { and, eq, inArray } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Effect, Schema } from "effect"
import * as P from "../execution/Protocol.ts"
import { requests, sessions } from "../execution/Tables.ts"
import { sourceReceipts } from "../import/execution-schema.ts"
import * as Source from "../import/Source.ts"
import * as M from "../persistence/Model.ts"
import { D1Binding } from "../storage/D1.ts"
import { Receipt } from "./Admission.ts"
import type * as C from "./Model.ts"

const Envelope = Schema.Struct({
  workspaceId: M.Identifier,
  kind: Schema.Literals(["turns", "steers", "prompts", "commands"]),
  sourceKey: Schema.NonEmptyString,
  importId: M.Identifier,
  planDigest: Schema.NonEmptyString,
  sessionId: Schema.NullOr(P.SessionId),
  turnId: Schema.NullOr(P.TurnId),
  value: Schema.String,
})

export const lookup = Effect.fn("ImportedConnectionReceipts.lookup")(function* (
  machineId: P.MachineId,
  current: P.Session,
  input: typeof C.Incoming.Type,
) {
  if (current.machineId !== machineId)
    return yield* new M.PersistenceError({ reason: "forbidden" })
  const db = drizzle(yield* D1Binding)
  const messageKey = `message/discord:${input.threadId}/${input.messageId}`
  const keys =
    input.command === "stop"
      ? [messageKey, `stop/discord:${input.threadId}/${input.messageId}`]
      : [messageKey, input.messageId]
  const rows = yield* M.query(() =>
    db
      .select()
      .from(sourceReceipts)
      .where(
        and(
          eq(sourceReceipts.workspaceId, input.workspaceId),
          inArray(sourceReceipts.sourceKey, keys),
          inArray(sourceReceipts.kind, [
            "turns",
            "steers",
            "prompts",
            "commands",
          ]),
        ),
      )
      .limit(8),
  )
  if (rows.length === 0) return null
  const receipt = (
    sessionId: P.SessionId,
    sourceKey: string,
    disposition:
      | "Completed"
      | "Steered"
      | "PromptConsumed"
      | "CommandConsumed"
      | "Pending"
      | "Cancelled",
  ) => Receipt.cases.Imported.make({ sessionId, sourceKey, disposition })
  let consumed: typeof Receipt.cases.Imported.Type | null = null
  for (const raw of rows) {
    const row = yield* M.decode(Envelope, raw, "corrupt_store")
    let sessionId = row.sessionId
    const turnId = row.turnId
    if (sessionId === null && turnId !== null) {
      const related = yield* M.query(() =>
        db
          .select({ sessionId: sourceReceipts.sessionId })
          .from(sourceReceipts)
          .where(
            and(
              eq(sourceReceipts.workspaceId, input.workspaceId),
              eq(sourceReceipts.importId, row.importId),
              eq(sourceReceipts.planDigest, row.planDigest),
              eq(sourceReceipts.kind, "turns"),
              eq(sourceReceipts.turnId, turnId),
            ),
          )
          .limit(1),
      )
      sessionId =
        related[0]?.sessionId === undefined || related[0].sessionId === null
          ? null
          : yield* M.decode(P.SessionId, related[0].sessionId, "corrupt_store")
    }
    if (sessionId === null)
      return yield* new M.PersistenceError({ reason: "conflict" })
    const owners = yield* M.query(() =>
      db
        .select({
          sessionId: sessions.sessionId,
          threadId: sessions.threadId,
          machineId: sessions.machineId,
          revision: sessions.revision,
          ended: sessions.ended,
          successorId: sessions.successorId,
        })
        .from(sessions)
        .where(eq(sessions.sessionId, sessionId))
        .limit(1),
    )
    if (owners[0] === undefined)
      return yield* new M.PersistenceError({ reason: "corrupt_store" })
    const owner = yield* M.decode(P.Session, owners[0], "corrupt_store")
    if (owner.threadId !== current.threadId)
      return yield* new M.PersistenceError({ reason: "forbidden" })
    if (row.kind === "commands") {
      const command = yield* M.readJson(Source.Command, row.value)
      if (
        command.event_key !== row.sourceKey ||
        (command.thread !== null &&
          command.thread !== `discord:${input.threadId}`)
      )
        return yield* new M.PersistenceError({ reason: "corrupt_store" })
      if (command.ran_at === null)
        return yield* new M.PersistenceError({ reason: "conflict" })
      consumed = receipt(owner.sessionId, row.sourceKey, "CommandConsumed")
    } else if (row.kind === "turns") {
      const turn = yield* M.readJson(Source.Turn, row.value)
      if (
        turn.request_key !== row.sourceKey ||
        (turn.session_id !== null && turn.session_id !== owner.sessionId) ||
        (turn.turn_id !== null && turn.turn_id !== row.turnId)
      )
        return yield* new M.PersistenceError({ reason: "corrupt_store" })
      if (turn.outcome !== null) {
        consumed = receipt(owner.sessionId, row.sourceKey, "Completed")
      } else {
        const pending = yield* M.query(() =>
          db
            .select()
            .from(requests)
            .where(
              and(
                eq(requests.requestKey, row.sourceKey),
                eq(requests.sessionId, owner.sessionId),
              ),
            )
            .limit(1),
        )
        if (pending[0] === undefined)
          return yield* new M.PersistenceError({ reason: "conflict" })
        const work = yield* M.decode(
          P.WorkRequest,
          {
            sessionId: pending[0].sessionId,
            requestKey: pending[0].requestKey,
            turnId: pending[0].turnId,
            createdAt: pending[0].createdAt,
            payload: yield* M.readJson(P.RequestPayload, pending[0].payload),
          },
          "corrupt_store",
        )
        if (work.turnId !== row.turnId)
          return yield* new M.PersistenceError({ reason: "corrupt_store" })
        const state = yield* M.decode(
          Schema.Literals(["Pending", "Claimed", "Finished", "Cancelled"]),
          pending[0].state,
          "corrupt_store",
        )
        if (state === "Finished")
          consumed = receipt(owner.sessionId, row.sourceKey, "Completed")
        else if (state === "Cancelled")
          consumed = receipt(owner.sessionId, row.sourceKey, "Cancelled")
        else consumed = receipt(owner.sessionId, row.sourceKey, "Pending")
      }
    } else if (row.kind === "prompts") {
      const prompt = yield* M.readJson(Source.StoredPrompt, row.value)
      if (
        prompt.request_key !== row.sourceKey ||
        (prompt.session_id !== null && prompt.session_id !== owner.sessionId)
      )
        return yield* new M.PersistenceError({ reason: "corrupt_store" })
      consumed ??= receipt(owner.sessionId, row.sourceKey, "PromptConsumed")
    } else {
      const steer = yield* M.readJson(Source.Steer, row.value)
      if (steer.request_key !== row.sourceKey || steer.turn_id !== row.turnId)
        return yield* new M.PersistenceError({ reason: "corrupt_store" })
      if (steer.turn_id === null)
        return yield* new M.PersistenceError({ reason: "conflict" })
      consumed = receipt(owner.sessionId, row.sourceKey, "Steered")
    }
  }
  return consumed
})
