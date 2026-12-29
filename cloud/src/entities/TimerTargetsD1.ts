import { and, eq, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Context, Effect, Schema } from "effect"
import * as C from "../connections/Model.ts"
import * as P from "../execution/Protocol.ts"
import {
  ConnectionOwner,
  ConnectionStore,
} from "../persistence/ConnectionStore.ts"
import * as M from "../persistence/Model.ts"
import { connectionOwners, connectionRecords } from "../persistence/schema.ts"
import { sessions } from "../execution/Tables.ts"
import { D1Binding } from "../storage/D1.ts"
import { TimerError } from "./TimerProtocol.ts"
import { fingerprint } from "./CommandIdentity.ts"
import type { GateIdentity } from "../import/Gate.ts"

export const Target = Schema.Struct({
  ...C.Address.fields,
  threadId: M.Identifier,
  actorId: M.Identifier,
})
export const ImportTarget = Schema.Struct({
  machineId: P.MachineId,
  plugin: M.Identifier,
  sourceThread: M.Identifier,
  target: Target,
  session: Schema.Struct({ sessionId: P.SessionId, threadId: P.ThreadId }),
})
export class TimerTargetImport extends Context.Service<
  TimerTargetImport,
  {
    readonly prepare: (
      identity: GateIdentity,
      entry: typeof ImportTarget.Encoded,
    ) => Effect.Effect<void, TimerError>
    readonly apply: (
      identity: GateIdentity,
      entry: typeof ImportTarget.Encoded,
    ) => Effect.Effect<P.Session, TimerError>
  }
>()("chad/cloud/entities/TimerTargetImport") {}
const Mapping = Schema.Struct({
  version: Schema.Literal(1),
  target: Target,
  canonicalThreadId: P.ThreadId,
  baseSessionId: P.SessionId,
})
const shard = (threadId: string) => `timer-target/${threadId}`
const originalShard = (target: typeof Target.Type) =>
  `timer-original/${fingerprint([target.workspaceId, target.connectionId, target.threadId])}`

export const seedMappingRows = (
  connectorId: P.MachineId,
  target: typeof Target.Type,
  session: Pick<P.Session, "sessionId" | "threadId">,
) => {
  const content = {
    version: 1,
    target,
    canonicalThreadId: session.threadId,
    baseSessionId: session.sessionId,
  }
  return [shard(session.threadId), originalShard(target)].map((shardId) => ({
    workspaceId: target.workspaceId,
    connectionId: target.connectionId,
    shardId,
    connectorId,
    revision: 1,
    resume: JSON.stringify({ _tag: "Json", content }),
  }))
}

export const nativeThreadMapping = (
  target: typeof Target.Type,
  canonical: typeof P.ThreadId.Type,
) => ({
  key: `native-timer-thread/${canonical}`,
  value: {
    _tag: "Json",
    content: JSON.stringify({
      canonical,
      source: {
        connection: target.connectionId,
        platform: "discord",
        threadId: target.threadId,
        actorId: target.actorId,
      },
    }),
  } satisfies M.Payload,
})

export const owner = Effect.fn("TimerTargets.owner")(function* (
  target: Pick<typeof Target.Type, "workspaceId" | "connectionId">,
) {
  const db = drizzle(yield* D1Binding)
  const rows = yield* M.query(() =>
    db
      .select({
        workspaceId: connectionOwners.workspaceId,
        connectorId: connectionOwners.connectorId,
        ownershipGeneration: connectionOwners.ownershipGeneration,
      })
      .from(connectionOwners)
      .where(
        and(
          eq(connectionOwners.workspaceId, target.workspaceId),
          eq(connectionOwners.connectionId, target.connectionId),
        ),
      )
      .limit(1),
  )
  if (rows[0] === undefined)
    return yield* new M.PersistenceError({ reason: "forbidden" })
  return yield* M.decode(
    Schema.Struct({
      ...ConnectionOwner.fields,
      connectorId: P.MachineId,
      ownershipGeneration: M.StoredRevision,
    }),
    rows[0],
    "corrupt_store",
  )
})

export const sourceTarget = Effect.fn("TimerTargets.sourceTarget")(function* (
  scope: Pick<typeof Target.Type, "workspaceId" | "connectionId" | "actorId">,
  threadId: string,
) {
  const db = drizzle(yield* D1Binding)
  const owners = yield* M.query(() =>
    db
      .select()
      .from(connectionOwners)
      .where(eq(connectionOwners.workspaceId, scope.workspaceId))
      .limit(51),
  )
  if (owners.length === 0)
    return yield* new M.PersistenceError({ reason: "forbidden" })
  if (owners.length > 50)
    return yield* new M.PersistenceError({ reason: "storage" })
  const candidates = yield* Effect.forEach(
    owners,
    Effect.fnUntraced(function* (owner) {
      const digest = yield* M.query(() =>
        crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(
            JSON.stringify([scope.workspaceId, owner.connectionId, threadId]),
          ),
        ),
      )
      return {
        connectionId: owner.connectionId,
        connectorId: owner.connectorId,
        shardId: originalShard({
          ...scope,
          connectionId: owner.connectionId,
          threadId,
        }),
        canonical: `chat-thread:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`,
      }
    }),
    { concurrency: 4 },
  )
  const rows = yield* M.query(() =>
    db.all(sql`
    SELECT json_extract(candidate.value, '$.connectionId') AS connectionId,
      record.resume AS resume, ordinary.thread_id AS ordinaryThread
    FROM json_each(${JSON.stringify(candidates)}) AS candidate
    LEFT JOIN persistence_connection_records AS record
      ON record.workspace_id = ${scope.workspaceId}
      AND record.connection_id = json_extract(candidate.value, '$.connectionId')
      AND record.shard_id = json_extract(candidate.value, '$.shardId')
      AND record.connector_id = json_extract(candidate.value, '$.connectorId')
    LEFT JOIN execution_sessions AS ordinary
      ON ordinary.thread_id = json_extract(candidate.value, '$.canonical') AND ordinary.ended = 0
    WHERE record.resume IS NOT NULL OR ordinary.session_id IS NOT NULL
  `),
  )
  const known = yield* M.decode(
    Schema.Array(
      Schema.Struct({
        connectionId: M.Identifier,
        resume: Schema.NullOr(Schema.String),
        ordinaryThread: Schema.NullOr(P.ThreadId),
      }),
    ),
    rows,
    "corrupt_store",
  )
  const targets = new Map<string, typeof Target.Type>()
  for (const row of known) {
    if (row.resume !== null) {
      const payload = yield* M.readJson(M.Payload, row.resume)
      if (payload._tag !== "Json")
        return yield* new M.PersistenceError({ reason: "corrupt_store" })
      const value = yield* M.decode(Mapping, payload.content, "corrupt_store")
      if (
        value.target.workspaceId !== scope.workspaceId ||
        value.target.connectionId !== row.connectionId ||
        value.target.threadId !== threadId
      )
        return yield* new M.PersistenceError({ reason: "conflict" })
      targets.set(value.canonicalThreadId, value.target)
      if (
        row.ordinaryThread !== null &&
        row.ordinaryThread !== value.canonicalThreadId
      )
        return yield* new M.PersistenceError({ reason: "conflict" })
    } else if (row.ordinaryThread !== null) {
      targets.set(row.ordinaryThread, {
        ...scope,
        connectionId: row.connectionId,
        threadId,
      })
    }
  }
  if (targets.size > 1)
    return yield* new M.PersistenceError({ reason: "conflict" })
  const selected = targets.values().next().value
  if (selected !== undefined) return selected
  const only = owners[0]
  if (owners.length !== 1 || only === undefined)
    return yield* new M.PersistenceError({ reason: "conflict" })
  return { ...scope, connectionId: only.connectionId, threadId }
})

export const anchor = Effect.fn("TimerTargets.anchor")(function* (
  target: typeof Target.Type,
  owner: ConnectionOwner,
) {
  const store = yield* ConnectionStore
  const saved = yield* store.get(owner, {
    connectionId: target.connectionId,
    shardId: originalShard(target),
  })
  if (saved === null || saved.resume === null) return null
  if (saved.resume._tag !== "Json") {
    return yield* new M.PersistenceError({ reason: "conflict" })
  }
  const value = yield* M.decode(Mapping, saved.resume.content)
  if (
    value.target.workspaceId !== target.workspaceId ||
    value.target.connectionId !== target.connectionId ||
    value.target.threadId !== target.threadId
  )
    return yield* new M.PersistenceError({ reason: "conflict" })
  return { sessionId: value.baseSessionId, threadId: value.canonicalThreadId }
})

export const remember = Effect.fn("TimerTargets.remember")(function* (
  machineId: P.MachineId,
  target: typeof Target.Type,
  session: P.Session,
  owner: ConnectionOwner,
) {
  const store = yield* ConnectionStore
  if (session.machineId !== machineId) {
    return yield* new M.PersistenceError({ reason: "forbidden" })
  }
  const address = {
    connectionId: target.connectionId,
    shardId: shard(session.threadId),
  }
  const existing = yield* anchor(target, owner)
  if (existing !== null && existing.threadId !== session.threadId) {
    return yield* new M.PersistenceError({ reason: "conflict" })
  }
  const value = yield* M.decode(Mapping, {
    version: 1,
    target,
    canonicalThreadId: session.threadId,
    baseSessionId: existing?.sessionId ?? session.sessionId,
  })
  const saved = yield* store.get(owner, address)
  if (saved !== null && saved.resume !== null) {
    if (saved.resume._tag !== "Json")
      return yield* new M.PersistenceError({ reason: "conflict" })
    const previous = yield* M.decode(Mapping, saved.resume.content)
    if (
      previous.canonicalThreadId !== session.threadId ||
      previous.target.workspaceId !== target.workspaceId ||
      previous.target.connectionId !== target.connectionId ||
      previous.target.threadId !== target.threadId
    )
      return yield* new M.PersistenceError({ reason: "conflict" })
  } else {
    yield* store.update(owner, {
      ...address,
      expectedRevision: saved?.revision ?? 0,
      resume: { _tag: "Json", content: value },
    })
  }
  if (existing === null) {
    yield* store.update(owner, {
      connectionId: target.connectionId,
      shardId: originalShard(target),
      expectedRevision: 0,
      resume: { _tag: "Json", content: value },
    })
  }
})

export const lookup = Effect.fn("TimerTargets.lookup")(function* (
  machineId: P.MachineId,
  threadId: typeof P.ThreadId.Type,
) {
  const db = drizzle(yield* D1Binding)
  const rows = yield* Effect.tryPromise({
    try: () =>
      db
        .select({ record: connectionRecords })
        .from(connectionRecords)
        .innerJoin(
          connectionOwners,
          and(
            eq(connectionOwners.workspaceId, connectionRecords.workspaceId),
            eq(connectionOwners.connectionId, connectionRecords.connectionId),
            eq(connectionOwners.connectorId, connectionRecords.connectorId),
          ),
        )
        .innerJoin(
          sessions,
          and(
            eq(sessions.threadId, threadId),
            eq(sessions.machineId, machineId),
            eq(sessions.ended, false),
          ),
        )
        .where(and(eq(connectionRecords.shardId, shard(threadId))))
        .limit(2),
    catch: () => new TimerError({ reason: "DispatchUnavailable" }),
  })
  if (rows.length !== 1 || rows[0] === undefined) {
    return yield* new TimerError({ reason: "NotFound" })
  }
  const row = rows[0].record
  const payload = yield* M.readJson(M.Payload, row.resume).pipe(
    Effect.mapError(() => new TimerError({ reason: "CorruptState" })),
  )
  if (payload._tag !== "Json")
    return yield* new TimerError({ reason: "CorruptState" })
  const value = yield* M.decode(Mapping, payload.content).pipe(
    Effect.mapError(() => new TimerError({ reason: "CorruptState" })),
  )
  if (
    value.canonicalThreadId !== threadId ||
    value.target.workspaceId !== row.workspaceId ||
    value.target.connectionId !== row.connectionId
  )
    return yield* new TimerError({ reason: "CorruptState" })
  return value.target
})
