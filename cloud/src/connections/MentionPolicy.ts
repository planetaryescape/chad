import { and, eq, sql, type SQL } from "drizzle-orm"
import { Context, Effect, Layer, Schema } from "effect"
import * as Messages from "../../../src/MentionMessages.ts"
import * as CommandCompletion from "../execution/CommandCompletion.ts"
import {
  canonical,
  D1ExecutionStore,
  parse,
  parseJson,
  read,
  retryConflict,
} from "../execution/D1Store.ts"
import { ExecutionError, type Failure } from "../execution/Errors.ts"
import * as P from "../execution/Protocol.ts"
import { executionAllowedSql } from "../import/Gate.ts"
import { ConnectionOwner, ownedBy } from "../persistence/ConnectionStore.ts"
import * as M from "../persistence/Model.ts"
import { connectionOwners } from "../persistence/schema.ts"
import { Authorize, Commands } from "./Commands.ts"

// These records are connection-owned and remain visible to fenced transfers.
// Generic connector resume writes may never write this namespace.
export const shardPrefix = "mention-policy/"
const baselineShard = `${shardPrefix}v1/baseline`
const ThreadId = Schema.NonEmptyString.check(Schema.isMaxLength(1024))
const Scope = Schema.Struct({
  workspaceId: M.Identifier,
  connectionId: M.Identifier,
})
export const Initialize = Schema.Struct({
  ...Scope.fields,
  channels: Schema.Array(ThreadId).check(Schema.isMaxLength(2048)),
})
export const Read = Schema.Struct({
  ...Scope.fields,
  actorId: M.Identifier,
  threadId: ThreadId,
})
export const Result = Schema.Struct({ summary: Schema.String })
const SavedResult = Schema.Struct({
  summary: Schema.String,
  changed: Schema.Boolean,
})
const Baseline = Schema.Struct({
  _tag: Schema.Literal("Json"),
  content: Schema.Struct({
    version: Schema.Literal(1),
    channels: Initialize.fields.channels,
  }),
})
const Override = Schema.Struct({
  _tag: Schema.Literal("Json"),
  content: Schema.Struct({
    version: Schema.Literal(1),
    threadId: ThreadId,
    listed: Schema.Boolean,
  }),
})
type FailureWithPersistence = Failure | M.PersistenceError

const digest = (value: string) =>
  Effect.tryPromise({
    try: async () =>
      Array.from(
        new Uint8Array(
          await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(value),
          ),
        ),
        (byte) => byte.toString(16).padStart(2, "0"),
      ).join(""),
    catch: () => new M.PersistenceError({ reason: "storage" }),
  })

const permission = (
  owner: ConnectionOwner,
  input: typeof Scope.Type,
  actorId?: string,
) => sql`${ownedBy(owner, input.connectionId)}
  AND EXISTS (SELECT 1 FROM execution_machines
    WHERE machine_id = ${owner.connectorId} AND revoked = 0)
  AND ${
    actorId === undefined
      ? sql`1`
      : sql`EXISTS (
    SELECT 1 FROM connection_policies p, json_each(p.actor_ids) actor
    WHERE p.workspace_id = ${input.workspaceId} AND p.connection_id = ${input.connectionId}
      AND actor.value = ${actorId})`
  }`

export class MentionPolicy extends Context.Service<
  MentionPolicy,
  {
    readonly initialize: (
      owner: ConnectionOwner,
      input: typeof Initialize.Type,
    ) => Effect.Effect<{ readonly initialized: true }, FailureWithPersistence>
    readonly read: (
      owner: ConnectionOwner,
      input: typeof Read.Type,
    ) => Effect.Effect<
      { readonly initialized: boolean; readonly listed: boolean },
      FailureWithPersistence
    >
    readonly command: (
      machineId: P.MachineId,
      input: typeof Authorize.Type,
    ) => Effect.Effect<typeof Result.Type, FailureWithPersistence>
  }
>()("chad/cloud/connections/MentionPolicy") {}

export const layer = Layer.effect(
  MentionPolicy,
  Effect.gen(function* () {
    const store = yield* D1ExecutionStore
    const commands = yield* Commands
    const check = Effect.fnUntraced(function* (guard: SQL) {
      const rows = yield* parse(
        Schema.Array(Schema.Struct({ allowed: Schema.Int })),
        yield* read(() =>
          store.db.all(
            sql`SELECT CASE WHEN ${guard} THEN 1 ELSE 0 END AS allowed`,
          ),
        ),
      )
      if (rows[0]?.allowed !== 1)
        return yield* new ExecutionError({ reason: "Forbidden" })
    })
    const initialize = Effect.fn("MentionPolicy.initialize")(function* (
      rawOwner: ConnectionOwner,
      raw: typeof Initialize.Type,
    ) {
      const owner = yield* M.decode(ConnectionOwner, rawOwner)
      const input = yield* M.decode(Initialize, raw)
      if (owner.workspaceId !== input.workspaceId)
        return yield* new ExecutionError({ reason: "Forbidden" })
      const baseline = canonical({
        _tag: "Json",
        content: { version: 1, channels: [...new Set(input.channels)] },
      })
      if (new TextEncoder().encode(baseline).length > 64 * 1024)
        return yield* new ExecutionError({ reason: "InvalidInput" })
      const guard = permission(owner, input)
      yield* read(() =>
        store.db.run(sql`INSERT INTO persistence_connection_records
        (workspace_id,connection_id,shard_id,connector_id,revision,resume)
        SELECT ${input.workspaceId},${input.connectionId},${baselineShard},${owner.connectorId},1,${baseline}
        WHERE ${guard} ON CONFLICT DO NOTHING`),
      )
      yield* check(guard)
      return { initialized: true } as const
    })
    // Both records are exact composite-PK probes; actor and ownership are checked
    // in the same statement as the values, not only in the HTTP authorization.
    const snapshot = Effect.fnUntraced(function* (
      owner: ConnectionOwner,
      input: typeof Read.Type,
    ) {
      const shard = `${shardPrefix}v1/thread/${yield* digest(input.threadId)}`
      const rows = yield* parse(
        Schema.Array(
          Schema.Struct({
            allowed: Schema.Int,
            baseline_revision: Schema.NullOr(Schema.Int),
            baseline: Schema.NullOr(Schema.String),
            override_revision: Schema.NullOr(Schema.Int),
            override: Schema.NullOr(Schema.String),
          }),
        ),
        yield* read(() =>
          store.db.all(sql`SELECT
          CASE WHEN ${permission(owner, input, input.actorId)} THEN 1 ELSE 0 END AS allowed,
          b.revision AS baseline_revision,b.resume AS baseline,
          o.revision AS override_revision,o.resume AS override
          FROM (SELECT 1) seed
          LEFT JOIN persistence_connection_records b ON b.workspace_id = ${input.workspaceId}
            AND b.connection_id = ${input.connectionId} AND b.shard_id = ${baselineShard}
          LEFT JOIN persistence_connection_records o ON o.workspace_id = ${input.workspaceId}
            AND o.connection_id = ${input.connectionId} AND o.shard_id = ${shard}`),
        ),
      )
      const row = rows[0]
      if (
        row === undefined ||
        row.allowed !== 1 ||
        owner.workspaceId !== input.workspaceId
      )
        return yield* new ExecutionError({ reason: "Forbidden" })
      const baseline =
        row.baseline === null ? null : yield* parseJson(Baseline, row.baseline)
      const override =
        row.override === null ? null : yield* parseJson(Override, row.override)
      if (override !== null && override.content.threadId !== input.threadId)
        return yield* new ExecutionError({ reason: "RequestConflict" })
      return {
        initialized: baseline !== null,
        listed:
          baseline !== null &&
          (override?.content.listed ??
            baseline.content.channels.includes(input.threadId)),
        shard,
        baselineRevision: row.baseline_revision,
        overrideRevision: row.override_revision,
      }
    })
    const readPolicy = Effect.fn("MentionPolicy.read")(function* (
      rawOwner: ConnectionOwner,
      raw: typeof Read.Type,
    ) {
      const owner = yield* M.decode(ConnectionOwner, rawOwner)
      const input = yield* M.decode(Read, raw)
      const state = yield* snapshot(owner, input)
      return { initialized: state.initialized, listed: state.listed }
    })
    const command = Effect.fn("MentionPolicy.command")(function* (
      machineId: P.MachineId,
      raw: typeof Authorize.Type,
    ) {
      const input = yield* M.decode(Authorize, raw)
      const { execution } = input
      yield* commands.authorize(machineId, input)
      const { work } = yield* store.request(execution.requestKey)
      if (work.payload._tag !== "Command" || work.payload.command !== "mention")
        return yield* new ExecutionError({ reason: "InvalidInput" })
      const payload = work.payload
      const target = payload.target
      const owners = yield* read(() =>
        store.db
          .select()
          .from(connectionOwners)
          .where(
            and(
              eq(connectionOwners.workspaceId, target.workspaceId),
              eq(connectionOwners.connectionId, target.connectionId),
            ),
          )
          .limit(1),
      )
      const owner = yield* parse(ConnectionOwner, owners[0])
      const guard = sql`${executionAllowedSql} AND ${CommandCompletion.allowed(work, execution)}
        AND ${permission(owner, target, target.actorId)}
        AND EXISTS (SELECT 1 FROM execution_attempts a JOIN execution_machines m ON m.machine_id = a.machine_id
          WHERE a.attempt_id = ${execution.attemptId} AND a.session_id = ${execution.sessionId}
            AND a.request_key = ${execution.requestKey} AND a.turn_id = ${execution.turnId}
            AND a.machine_id = ${machineId} AND a.incarnation_id = ${execution.machine.incarnationId}
            AND a.state = 'Running' AND m.revoked = 0 AND m.incarnation_id = a.incarnation_id)`
      const operationId = P.OperationId.make(
        `mention:${yield* digest(work.requestKey)}`,
      )
      // Logical identity deliberately excludes attempt/incarnation: reconciliation
      // must return the original outcome without undoing a later channel edit.
      const identity = { requestKey: work.requestKey, payload }
      const replayed = yield* store.replay(
        work.sessionId,
        operationId,
        "Mention",
        identity,
        SavedResult,
      )
      if (replayed !== null) {
        yield* check(guard)
        return { summary: replayed.summary }
      }
      const state = yield* snapshot(owner, target)
      let changed = false
      let summary: string
      const writes: Array<SQL> = []
      const facts = payload.mention
      if (facts?.kind === undefined) summary = Messages.mentionUnchecked
      else if (facts.kind === "direct") summary = Messages.mentionDirect
      else if (payload.to === undefined) {
        let mode: "listed" | "session" | "needed" = "needed"
        if (facts.known) mode = "session"
        if (state.listed) mode = "listed"
        summary = Messages.mentionState(mode)
      } else {
        if (!state.initialized)
          return yield* new ExecutionError({ reason: "UnavailableCapability" })
        const listed = payload.to === "off"
        changed = listed !== state.listed
        summary =
          payload.to === "on" && facts.known
            ? Messages.mentionSessionKept(changed)
            : Messages.mentionChanged(payload.to === "on", changed)
        writes.push(sql`INSERT INTO persistence_connection_records
          (workspace_id,connection_id,shard_id,connector_id,revision,resume)
          VALUES (${target.workspaceId},${target.connectionId},${state.shard},${owner.connectorId},1,
            ${canonical({ _tag: "Json", content: { version: 1, threadId: target.threadId, listed } })})
          ON CONFLICT(workspace_id,connection_id,shard_id) DO UPDATE SET
            revision = persistence_connection_records.revision + 1,resume = excluded.resume`)
      }
      const revisions = sql`COALESCE((SELECT revision FROM persistence_connection_records
        WHERE workspace_id = ${target.workspaceId} AND connection_id = ${target.connectionId}
          AND shard_id = ${baselineShard}),0) = ${state.baselineRevision ?? 0}
        AND COALESCE((SELECT revision FROM persistence_connection_records
        WHERE workspace_id = ${target.workspaceId} AND connection_id = ${target.connectionId}
          AND shard_id = ${state.shard}),0) = ${state.overrideRevision ?? 0}`
      const current = yield* store.session(work.sessionId)
      writes.push(
        store.record(work.sessionId, operationId, "Mention", identity, {
          summary,
          changed,
        }),
      )
      yield* store.commit(
        current,
        writes,
        execution.machine,
        sql`${guard} AND ${revisions}`,
      )
      return { summary }
    }, retryConflict)
    return MentionPolicy.of({ initialize, read: readPolicy, command })
  }),
)
