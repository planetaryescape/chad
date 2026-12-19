import { eq, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Effect, Layer, Option } from "effect"
import { ChatThread } from "effect/chat"
import { CronError } from "../cron/Model.ts"
import { CronThreadAssignment } from "../cron/Store.ts"
import { connectionOwners, connectionRecords } from "../persistence/schema.ts"
import { sessions } from "../execution/Tables.ts"
import { D1Binding } from "../storage/D1.ts"
import { fingerprint } from "./CommandIdentity.ts"

export const layer = Layer.effect(
  CronThreadAssignment,
  Effect.gen(function* () {
    const db = drizzle(yield* D1Binding)
    const query = <A>(run: () => PromiseLike<A>) =>
      Effect.tryPromise({
        try: async () => await run(),
        catch: () => new CronError({ reason: "storage" }),
      })
    return CronThreadAssignment.of({
      guard: Effect.fn("CronThreadAssignment.guard")(function* (input) {
        const source = ChatThread.fromString(input.sourceThread)
        if (Option.isNone(source))
          return yield* new CronError({ reason: "invalid_input" })
        const connections = yield* query(() =>
          db
            .select({
              connectionId: connectionOwners.connectionId,
            })
            .from(connectionOwners)
            .where(eq(connectionOwners.workspaceId, input.workspaceId))
            .limit(51),
        )
        if (connections.length > 50)
          return yield* new CronError({ reason: "storage" })
        const canonical = yield* Effect.forEach(
          connections,
          Effect.fnUntraced(function* (connection) {
            const digest = yield* query(() =>
              crypto.subtle.digest(
                "SHA-256",
                new TextEncoder().encode(
                  JSON.stringify([
                    input.workspaceId,
                    connection.connectionId,
                    source.value.id,
                  ]),
                ),
              ),
            )
            return `chat-thread:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`
          }),
          { concurrency: 4 },
        )
        const candidates = JSON.stringify(
          connections.map((connection) => ({
            connectionId: connection.connectionId,
            shardId: `timer-original/${fingerprint([input.workspaceId, connection.connectionId, source.value.id])}`,
          })),
        )
        const stableConnections =
          connections.length === 0
            ? sql`NOT EXISTS (SELECT 1 FROM ${connectionOwners} WHERE ${connectionOwners.workspaceId} = ${input.workspaceId})`
            : sql`NOT EXISTS (
          SELECT 1 FROM ${connectionOwners}
          WHERE ${connectionOwners.workspaceId} = ${input.workspaceId}
            AND ${connectionOwners.connectionId} NOT IN
              (SELECT value FROM json_each(${JSON.stringify(connections.map((connection) => connection.connectionId))}))
        )`
        const predicate = sql`${stableConnections} AND NOT EXISTS (
        SELECT 1 FROM ${sessions}
        WHERE ${sessions.ended} = 0 AND ${sessions.machineId} <> ${input.targetMachineId}
          AND ${sessions.threadId} IN (
            SELECT value FROM json_each(${JSON.stringify(canonical)})
            UNION
            SELECT json_extract(${connectionRecords.resume}, '$.content.canonicalThreadId')
            FROM json_each(${candidates}) AS candidate
            INNER JOIN ${connectionRecords}
              ON ${connectionRecords.workspaceId} = ${input.workspaceId}
              AND ${connectionRecords.connectionId} = json_extract(candidate.value, '$.connectionId')
              AND ${connectionRecords.shardId} = json_extract(candidate.value, '$.shardId')
            INNER JOIN ${connectionOwners}
              ON ${connectionOwners.workspaceId} = ${connectionRecords.workspaceId}
              AND ${connectionOwners.connectionId} = ${connectionRecords.connectionId}
              AND ${connectionOwners.connectorId} = ${connectionRecords.connectorId}
            WHERE json_extract(${connectionRecords.resume}, '$.content.target.threadId') = ${source.value.id}
          )
      )`
        const allowed = yield* query(() =>
          db.get<{ allowed: number }>(
            sql`SELECT CASE WHEN ${predicate} THEN 1 ELSE 0 END AS allowed`,
          ),
        )
        if (allowed?.allowed !== 1)
          return yield* new CronError({ reason: "session_assignment_required" })
        return predicate
      }),
    })
  }),
)
