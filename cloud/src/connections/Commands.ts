import { and, eq, gt, inArray, sql, type SQL } from "drizzle-orm"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { ImportedState } from "../../../src/executor/NativeState.ts"
import * as SecretMessages from "../../../src/plugins/request-secret/Messages.ts"
import {
  D1ExecutionStore,
  canonical,
  parse,
  parseJson,
  read,
  retryConflict,
} from "../execution/D1Store.ts"
import { ExecutionError, type Failure } from "../execution/Errors.ts"
import * as P from "../execution/Protocol.ts"
import * as T from "../execution/Tables.ts"
import { sourceReceipts } from "../import/execution-schema.ts"
import * as Source from "../import/Source.ts"
import { executionAllowedSql } from "../import/Gate.ts"
import { ConnectionOwner, ownedBy } from "../persistence/ConnectionStore.ts"
import { connectionOwners, connectionRecords } from "../persistence/schema.ts"
import * as M from "../persistence/Model.ts"
import * as C from "./Model.ts"
import { PluginTurns, Target } from "./PluginTurns.ts"
import { connectionReceipts } from "./schema.ts"
import { ReceiptInput } from "./Admission.ts"
import * as CommandCompletion from "../execution/CommandCompletion.ts"
import {
  commandClaims,
  resetPages,
  secretContinuations,
} from "./commands-schema.ts"

export { Target }
export const Authorize = Schema.Struct({ execution: P.ExecutionRef })
const EventId = Schema.NonEmptyString.check(Schema.isMaxLength(1024))
const LocalCommand = Schema.Literals(["status", "model", "safe", "mention"])
export const Claim = Schema.Struct({
  ...Target.fields,
  eventId: EventId,
  command: LocalCommand,
})
export const ContinueSecret = Schema.Struct({
  ...Target.fields,
  eventId: EventId,
  name: Schema.String.check(
    Schema.isPattern(/^[A-Z_][A-Z0-9_]{0,63}$/),
    Schema.makeFilter((name) => name !== "CHAD_DOLLAR"),
  ),
  tag: M.Identifier,
  reloaded: Schema.Boolean,
})
export const ClaimReset = Schema.Struct({
  ...Target.fields,
  sessionId: P.SessionId,
  operationId: P.OperationId,
  cursor: Schema.optionalKey(P.SessionId),
})
export const ResetClaimResult = Schema.Struct({
  claimed: Schema.Boolean,
  next: Schema.NullOr(P.SessionId),
  entries: Schema.Array(
    Schema.Struct({
      sessionId: P.SessionId,
      previousSessionId: P.SessionId,
      operationId: P.OperationId,
      claimed: Schema.Boolean,
    }),
  ),
})
export const ResetList = Schema.Struct({
  identity: P.MachineIdentity,
  after: Schema.optionalKey(P.SessionId),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 })),
})
export const MachineReset = Schema.Struct({
  identity: P.MachineIdentity,
  sessionId: P.SessionId,
  operationId: P.OperationId,
  cursor: Schema.optionalKey(P.SessionId),
})
export const ResetListResult = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      session: P.Session,
      reset: P.ResetContext,
      target: Schema.NullOr(Target),
      kind: Schema.NullOr(Schema.Literals(["direct", "channel", "thread"])),
    }),
  ),
  next: Schema.NullOr(P.SessionId),
})
export const SecretResult = Schema.Union([
  Schema.Struct({ accepted: Schema.Literal(false) }),
  Schema.Struct({ accepted: Schema.Literal(true), request: P.WorkRequest }),
])
const rejected = SecretResult.members[0].make({ accepted: false })
export const GuardedSecret = Schema.Struct({
  ...ContinueSecret.fields,
  connectorId: P.MachineId,
  machineId: P.MachineId,
  sessionId: P.SessionId,
  canonicalThreadId: P.ThreadId,
})
type Error = Failure | M.PersistenceError
export class SecretContinuation extends Context.Service<
  SecretContinuation,
  {
    readonly admit: (
      input: typeof GuardedSecret.Type,
    ) => Effect.Effect<typeof SecretResult.Type, Error>
  }
>()("chad/cloud/connections/SecretContinuation") {}

export class Commands extends Context.Service<
  Commands,
  {
    readonly authorize: (
      machineId: P.MachineId,
      input: typeof Authorize.Type,
    ) => Effect.Effect<void, Error>
    readonly claim: (
      owner: ConnectionOwner,
      input: typeof Claim.Type,
    ) => Effect.Effect<{ readonly claimed: boolean }, Error>
    readonly current: (
      owner: ConnectionOwner,
      input: typeof Target.Type,
    ) => Effect.Effect<{ readonly session: P.Session | null }, Error>
    readonly continueSecret: (
      machineId: P.MachineId,
      input: typeof ContinueSecret.Type,
    ) => Effect.Effect<typeof SecretResult.Type, Error>
    readonly claimReset: (
      machineId: P.MachineId,
      input: typeof ClaimReset.Type,
    ) => Effect.Effect<typeof ResetClaimResult.Type, Error>
    readonly listResets: (
      machineId: P.MachineId,
      input: typeof ResetList.Type,
    ) => Effect.Effect<typeof ResetListResult.Type, Error>
    readonly peekReset: (
      machineId: P.MachineId,
      input: typeof MachineReset.Type,
    ) => Effect.Effect<typeof ResetClaimResult.Type, Error>
    readonly claimMachineReset: (
      machineId: P.MachineId,
      input: typeof MachineReset.Type,
    ) => Effect.Effect<typeof ResetClaimResult.Type, Error>
  }
>()("chad/cloud/connections/Commands") {}

const identity = (input: unknown) =>
  Effect.tryPromise({
    try: async () => {
      const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(canonical(input)),
      )
      return Array.from(new Uint8Array(digest), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("")
    },
    catch: () => new M.PersistenceError({ reason: "storage" }),
  })
const targetOf = (input: typeof Target.Type) => ({
  workspaceId: input.workspaceId,
  connectionId: input.connectionId,
  threadId: input.threadId,
  actorId: input.actorId,
})
const tagOf = (sessionId: string) => sessionId.replaceAll("-", "").slice(0, 12)
const permission = (owner: ConnectionOwner, input: typeof Target.Type) => sql`
  EXISTS (SELECT 1 FROM execution_machines WHERE machine_id = ${owner.connectorId} AND revoked = 0)
  AND ${ownedBy(owner, input.connectionId)}
  AND EXISTS (SELECT 1 FROM connection_policies, json_each(connection_policies.actor_ids)
    WHERE workspace_id = ${input.workspaceId} AND connection_id = ${input.connectionId}
    AND json_each.value = ${input.actorId})`
const resetPermission = (
  machineId: P.MachineId,
  input: typeof Target.Type,
) => sql`
  EXISTS (SELECT 1 FROM execution_machines WHERE machine_id = ${machineId} AND revoked = 0)
  AND EXISTS (SELECT 1 FROM persistence_connection_owners WHERE workspace_id = ${input.workspaceId}
    AND connection_id = ${input.connectionId})
  AND EXISTS (SELECT 1 FROM connection_policies, json_each(connection_policies.actor_ids)
    WHERE workspace_id = ${input.workspaceId} AND connection_id = ${input.connectionId}
    AND json_each.value = ${input.actorId})`

export const layer = Layer.effect(
  Commands,
  Effect.gen(function* () {
    const authority = yield* PluginTurns
    const continuation = yield* SecretContinuation
    const store = yield* D1ExecutionStore
    const authorize = Effect.fn("ConnectionCommands.authorize")(function* (
      machineId: P.MachineId,
      raw: typeof Authorize.Type,
    ) {
      const { execution } = yield* M.decode(Authorize, raw)
      yield* store.authorize(machineId, execution.machine)
      const { work } = yield* store.request(execution.requestKey)
      const rows = yield* parse(
        Schema.Array(Schema.Struct({ allowed: Schema.Int })),
        yield* read(() =>
          store.db.all(sql`SELECT CASE WHEN
          ${executionAllowedSql} AND ${CommandCompletion.allowed(work, execution)}
          AND EXISTS (SELECT 1 FROM execution_attempts a JOIN execution_machines m ON m.machine_id = a.machine_id
            WHERE a.attempt_id = ${execution.attemptId} AND a.session_id = ${execution.sessionId}
              AND a.request_key = ${execution.requestKey} AND a.turn_id = ${execution.turnId}
              AND a.machine_id = ${machineId} AND a.incarnation_id = ${execution.machine.incarnationId}
              AND a.state = 'Running' AND m.revoked = 0 AND m.incarnation_id = a.incarnation_id)
          THEN 1 ELSE 0 END AS allowed`),
        ),
      )
      if (rows[0]?.allowed !== 1)
        return yield* new ExecutionError({ reason: "Forbidden" })
    })
    const targetsFor = Effect.fnUntraced(function* (
      sessions: ReadonlyArray<P.Session>,
    ) {
      const targets = new Map<
        typeof P.ThreadId.Type,
        typeof Target.Type | null
      >()
      if (sessions.length === 0) return targets
      const rows = yield* read(() =>
        store.db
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
          .where(
            inArray(
              connectionRecords.shardId,
              sessions.map((session) => `timer-target/${session.threadId}`),
            ),
          ),
      )
      const Mapping = Schema.Struct({
        version: Schema.Literal(1),
        target: Target,
        canonicalThreadId: P.ThreadId,
        baseSessionId: P.SessionId,
      })
      for (const { record } of rows) {
        const payload = yield* M.readJson(M.Payload, record.resume)
        if (payload._tag !== "Json") continue
        const decoded = yield* Schema.decodeUnknownEffect(Mapping)(
          payload.content,
        ).pipe(Effect.option)
        if (decoded._tag === "None") continue
        const mapping = decoded.value
        if (
          record.shardId !== `timer-target/${mapping.canonicalThreadId}` ||
          record.workspaceId !== mapping.target.workspaceId ||
          record.connectionId !== mapping.target.connectionId
        )
          continue
        if (targets.has(mapping.canonicalThreadId))
          targets.set(mapping.canonicalThreadId, null)
        else targets.set(mapping.canonicalThreadId, mapping.target)
      }
      return targets
    })
    const current = Effect.fn("ConnectionCommands.current")(function* (
      rawOwner: ConnectionOwner,
      raw: typeof Target.Type,
    ) {
      const owner = yield* M.decode(ConnectionOwner, rawOwner)
      const input = yield* M.decode(Target, raw)
      return {
        session: yield* authority.gatewayCurrent(owner, input),
      }
    })
    const claim = Effect.fn("ConnectionCommands.claim")(function* (
      rawOwner: ConnectionOwner,
      raw: typeof Claim.Type,
    ) {
      const owner = yield* M.decode(ConnectionOwner, rawOwner)
      const machineId = yield* M.decode(P.MachineId, owner.connectorId)
      const input = yield* M.decode(Claim, raw)
      const session = yield* authority.gatewayCurrent(owner, targetOf(input))
      const sameEvent = eq(
        connectionReceipts.requestKey,
        `chat-message:${yield* identity([input.workspaceId, input.connectionId, input.eventId])}`,
      )
      const durable = Effect.gen(function* () {
        const rows = yield* read(() =>
          store.db.select().from(connectionReceipts).where(sameEvent).limit(1),
        )
        if (rows[0] === undefined) return false
        const accepted = yield* parseJson(ReceiptInput, rows[0].input)
        if (
          accepted.payload._tag !== "Command" ||
          input.command !== accepted.payload.command ||
          accepted.payload.target.threadId !== input.threadId ||
          accepted.payload.target.actorId !== input.actorId
        )
          return yield* new ExecutionError({ reason: "RequestConflict" })
        return true
      })
      if (yield* durable) return { claimed: false }
      const imported = yield* read(() =>
        store.db
          .select()
          .from(sourceReceipts)
          .where(
            and(
              eq(sourceReceipts.workspaceId, input.workspaceId),
              eq(sourceReceipts.kind, "commands"),
              eq(sourceReceipts.sourceKey, input.eventId),
            ),
          )
          .limit(1),
      )
      if (imported[0] !== undefined) {
        const row = imported[0]
        if (row.sessionId === null || session === null)
          return yield* new ExecutionError({ reason: "RequestConflict" })
        const previous = yield* store.session(
          yield* M.decode(P.SessionId, row.sessionId, "corrupt_store"),
        )
        if (previous.threadId !== session.threadId)
          return yield* new ExecutionError({ reason: "Forbidden" })
        const command = yield* M.readJson(Source.Command, row.value)
        if (
          command.event_key !== input.eventId ||
          command.ran_at === null ||
          (command.thread !== null &&
            command.thread !== `discord:${input.threadId}`)
        )
          return yield* new ExecutionError({ reason: "RequestConflict" })
        return { claimed: false }
      }
      const saved = yield* read(() =>
        store.db
          .insert(commandClaims)
          .select(
            store.db
              .select({
                workspaceId: sql<string>`${input.workspaceId}`.as(
                  "workspace_id",
                ),
                connectionId: sql<string>`${input.connectionId}`.as(
                  "connection_id",
                ),
                eventId: sql<string>`${input.eventId}`.as("event_id"),
                machineId: T.machines.machineId,
                threadId: sql<string>`${input.threadId}`.as("thread_id"),
                actorId: sql<string>`${input.actorId}`.as("actor_id"),
                command: sql<string>`${input.command}`.as("command"),
              })
              .from(T.machines)
              .where(
                and(
                  eq(T.machines.machineId, machineId),
                  permission(owner, input),
                  sql`NOT EXISTS (SELECT 1 FROM ${connectionReceipts} WHERE ${sameEvent})`,
                ),
              ),
          )
          .onConflictDoNothing()
          .returning(),
      )
      if (saved[0] !== undefined) return { claimed: true }
      const previous = yield* read(() =>
        store.db
          .select()
          .from(commandClaims)
          .where(
            and(
              eq(commandClaims.workspaceId, input.workspaceId),
              eq(commandClaims.connectionId, input.connectionId),
              eq(commandClaims.eventId, input.eventId),
            ),
          )
          .limit(1),
      )
      const row = previous[0]
      if (row === undefined) {
        if (yield* durable) return { claimed: false }
        yield* authority.gatewayCurrent(owner, targetOf(input))
        return yield* new ExecutionError({ reason: "RevisionConflict" })
      }
      if (
        row.threadId !== input.threadId ||
        row.actorId !== input.actorId ||
        row.command !== input.command
      )
        return yield* new ExecutionError({ reason: "RequestConflict" })
      return { claimed: false }
    })
    const continueSecret = Effect.fn("ConnectionCommands.continueSecret")(
      function* (machineId: P.MachineId, raw: typeof ContinueSecret.Type) {
        const input = yield* M.decode(ContinueSecret, raw)
        const session = yield* authority.gatewayCurrent(
          { workspaceId: input.workspaceId, connectorId: machineId },
          targetOf(input),
        )
        if (session === null) return rejected
        if (session.machineId !== machineId) return rejected
        return yield* continuation.admit({
          ...input,
          machineId: session.machineId,
          connectorId: machineId,
          sessionId: session.sessionId,
          canonicalThreadId: session.threadId,
        })
      },
    )
    const resetPage = Effect.fn("ConnectionCommands.resetPage")(function* (
      machineId: P.MachineId,
      input: typeof ClaimReset.Type,
      session: P.Session,
      grant: SQL,
      peek: boolean,
    ) {
      const snapshot = yield* store.snapshotState(session.sessionId)
      if (
        snapshot.reset === undefined ||
        snapshot.reset.operationId !== input.operationId
      ) {
        if (input.cursor !== undefined)
          return yield* new ExecutionError({ reason: "RevisionConflict" })
        return ResetClaimResult.make({
          claimed: false,
          entries: [],
          next: null,
        })
      }
      const entries: Array<{
        sessionId: P.SessionId
        previousSessionId: P.SessionId
        operationId: P.OperationId
      }> = []
      const visited = new Set<P.SessionId>()
      let successor = session
      let marker: typeof P.ResetContext.Type | undefined = snapshot.reset
      const cursor = input.cursor
      if (cursor !== undefined) {
        const pages = yield* read(() =>
          store.db
            .select()
            .from(resetPages)
            .where(
              and(
                eq(resetPages.workspaceId, input.workspaceId),
                eq(resetPages.connectionId, input.connectionId),
                eq(resetPages.headSessionId, session.sessionId),
                eq(resetPages.headOperationId, input.operationId),
                eq(resetPages.cursorSessionId, cursor),
              ),
            )
            .limit(1),
        )
        const page = pages[0]
        if (
          page === undefined ||
          page.machineId !== machineId ||
          page.canonicalThreadId !== session.threadId
        )
          return yield* new ExecutionError({ reason: "RequestConflict" })
        successor = yield* store.session(cursor)
        marker = (yield* store.snapshotState(cursor)).reset
        if (
          successor.machineId !== machineId ||
          successor.threadId !== session.threadId ||
          marker === undefined ||
          marker.operationId !== page.operationId
        )
          return yield* new ExecutionError({ reason: "RequestConflict" })
        if (!peek && !page.claimed)
          return yield* new ExecutionError({ reason: "RevisionConflict" })
      }
      while (marker !== undefined) {
        if (entries.length >= 100) break
        if (visited.has(successor.sessionId))
          return yield* new ExecutionError({ reason: "RequestConflict" })
        visited.add(successor.sessionId)
        const previous: P.Session = yield* store.session(
          marker.previousSessionId,
        )
        if (
          previous.machineId !== machineId ||
          previous.threadId !== session.threadId ||
          !previous.ended ||
          previous.successorId !== successor.sessionId
        )
          return yield* new ExecutionError({ reason: "RequestConflict" })
        entries.push({
          sessionId: successor.sessionId,
          previousSessionId: previous.sessionId,
          operationId: marker.operationId,
        })
        successor = previous
        marker = (yield* store.snapshotState(previous.sessionId)).reset
      }
      entries.reverse()
      const valid = sql`${grant} AND EXISTS (
      SELECT 1 FROM execution_sessions WHERE session_id = ${session.sessionId}
      AND machine_id = ${machineId} AND ended = 0
      AND json_extract(snapshot, '$.reset.operationId') = ${input.operationId}
      AND json_extract(snapshot, '$.reset.previousSessionId') = ${snapshot.reset.previousSessionId}
    )`
      if (!peek) {
        const noActive = sql`NOT EXISTS (
          WITH RECURSIVE ancestors(session_id) AS (
            SELECT json_extract(snapshot, '$.reset.previousSessionId')
            FROM execution_sessions WHERE session_id = ${session.sessionId}
            UNION
            SELECT json_extract(previous.snapshot, '$.reset.previousSessionId')
            FROM execution_sessions previous JOIN ancestors ON previous.session_id = ancestors.session_id
            WHERE json_extract(previous.snapshot, '$.reset.previousSessionId') IS NOT NULL
          )
          SELECT 1 FROM execution_attempts JOIN ancestors ON execution_attempts.session_id = ancestors.session_id
          WHERE execution_attempts.state IN ('Running', 'Interrupted')
        )`
        const active = yield* parse(
          Schema.Array(Schema.Struct({ allowed: Schema.Int })),
          yield* read(() =>
            store.db.all(
              sql`SELECT CASE WHEN ${noActive} THEN 1 ELSE 0 END AS allowed`,
            ),
          ),
        )
        if (active[0]?.allowed !== 1)
          return yield* new ExecutionError({ reason: "UnresolvedAttempt" })
      }
      const candidates = canonical(
        entries.map((entry) => ({
          sessionId: entry.sessionId,
          operationId: entry.operationId,
        })),
      )
      const Saved = Schema.Array(
        Schema.Struct({ session_id: P.SessionId, operation_id: P.OperationId }),
      )
      let saved: typeof Saved.Type = []
      if (!peek)
        saved = yield* parse(
          Schema.Array(
            Schema.Struct({
              session_id: P.SessionId,
              operation_id: P.OperationId,
            }),
          ),
          yield* read(() =>
            store.db.all(sql`INSERT INTO connection_reset_claims
        (workspace_id,connection_id,session_id,operation_id,machine_id,thread_id,actor_id)
          SELECT ${input.workspaceId},${input.connectionId},json_extract(candidate.value, '$.sessionId'),
          json_extract(candidate.value, '$.operationId'),${machineId},${input.threadId},${input.actorId}
          FROM json_each(${candidates}) AS candidate WHERE ${valid}
          ON CONFLICT DO NOTHING RETURNING session_id,operation_id`),
          ),
        )
      let next: P.SessionId | null = null
      if (marker !== undefined) {
        const cursorRows = yield* read(() =>
          store.db.all(sql`INSERT INTO connection_reset_pages
        (workspace_id,connection_id,head_session_id,head_operation_id,cursor_session_id,canonical_thread_id,machine_id,operation_id,claimed)
        SELECT ${input.workspaceId},${input.connectionId},${session.sessionId},${input.operationId},${successor.sessionId},
        ${session.threadId},${machineId},${marker.operationId},${peek ? 0 : 1} WHERE ${valid}
        ON CONFLICT DO UPDATE SET claimed = MAX(connection_reset_pages.claimed, excluded.claimed) RETURNING cursor_session_id`),
        )
        const cursors = yield* parse(
          Schema.Array(Schema.Struct({ cursor_session_id: P.SessionId })),
          cursorRows,
        )
        if (cursors.length !== 1)
          return yield* new ExecutionError({ reason: "RevisionConflict" })
        next = successor.sessionId
      } else if (!peek) {
        const completion = yield* read(() =>
          store.db.all(sql`INSERT INTO connection_reset_pages
          (workspace_id,connection_id,head_session_id,head_operation_id,cursor_session_id,canonical_thread_id,machine_id,operation_id,claimed)
          SELECT ${input.workspaceId},${input.connectionId},${session.sessionId},${input.operationId},${session.sessionId},
          ${session.threadId},${machineId},${input.operationId},1 WHERE ${valid}
          ON CONFLICT DO UPDATE SET claimed = 1 RETURNING cursor_session_id`),
        )
        if (completion.length !== 1)
          return yield* new ExecutionError({ reason: "RevisionConflict" })
      }
      const stillCurrent = yield* store.session(session.sessionId)
      if (
        stillCurrent.ended ||
        stillCurrent.machineId !== machineId ||
        stillCurrent.threadId !== session.threadId
      )
        return yield* new ExecutionError({ reason: "RevisionConflict" })
      const claimed = new Set(
        saved.map((entry) => `${entry.session_id}/${entry.operation_id}`),
      )
      return ResetClaimResult.make({
        claimed: saved.length > 0,
        next,
        entries: entries.map((entry) => ({
          sessionId: entry.sessionId,
          previousSessionId: entry.previousSessionId,
          operationId: entry.operationId,
          claimed: claimed.has(`${entry.sessionId}/${entry.operationId}`),
        })),
      })
    })
    const claimReset = Effect.fn("ConnectionCommands.claimReset")(function* (
      machineId: P.MachineId,
      raw: typeof ClaimReset.Type,
    ) {
      const input = yield* M.decode(ClaimReset, raw)
      const session = yield* authority.current(machineId, targetOf(input))
      if (session === null || session.sessionId !== input.sessionId) {
        if (input.cursor !== undefined)
          return yield* new ExecutionError({ reason: "RevisionConflict" })
        return ResetClaimResult.make({
          claimed: false,
          next: null,
          entries: [],
        })
      }
      return yield* resetPage(
        machineId,
        input,
        session,
        sql`${resetPermission(machineId, input)} AND ${executionAllowedSql}`,
        false,
      )
    })
    const resetKindsFor = Effect.fnUntraced(function* (
      sessions: ReadonlyArray<P.Session>,
    ) {
      const kinds = new Map<
        P.SessionId,
        "direct" | "channel" | "thread" | null
      >()
      if (sessions.length === 0) return kinds
      // Fetch the page's complete ancestry once, including foreign rows so
      // assignment or canonical-thread discontinuities cannot be hidden.
      // UNION deduplicates cycles; the traversal below rejects them.
      const rows = yield* read(() =>
        store.db.select().from(T.sessions)
          .where(sql`${T.sessions.sessionId} IN (
            WITH RECURSIVE ancestors(session_id) AS (
              SELECT value FROM json_each(${canonical(sessions.map((session) => session.sessionId))})
              UNION
              SELECT json_extract(previous.snapshot, '$.reset.previousSessionId')
              FROM execution_sessions previous JOIN ancestors ON previous.session_id = ancestors.session_id
              WHERE json_extract(previous.snapshot, '$.reset.previousSessionId') IS NOT NULL
            ) SELECT session_id FROM ancestors
          )`),
      )
      const ancestors = new Map<
        P.SessionId,
        {
          session: P.Session
          reset?: typeof P.ResetContext.Type
          nativeState?: Schema.Json
        }
      >()
      for (const row of rows) {
        const session = yield* parse(P.Session, row)
        const snapshot = yield* parseJson(
          Schema.Struct({
            reset: Schema.optionalKey(P.ResetContext),
            nativeState: Schema.optionalKey(Schema.Json),
          }),
          row.snapshot,
        )
        ancestors.set(session.sessionId, { session, ...snapshot })
      }
      for (const head of sessions) {
        const visited = new Set<P.SessionId>()
        let id = head.sessionId
        let successor: P.Session | undefined
        let kind: "direct" | "channel" | "thread" | null = null
        while (true) {
          const current = ancestors.get(id)
          if (
            current === undefined ||
            visited.has(id) ||
            current.session.machineId !== head.machineId ||
            current.session.threadId !== head.threadId ||
            (successor !== undefined &&
              (!current.session.ended ||
                current.session.successorId !== successor.sessionId))
          )
            return yield* new ExecutionError({ reason: "RequestConflict" })
          visited.add(id)
          const native = Schema.decodeUnknownOption(ImportedState)(
            current.nativeState,
          )
          if (kind === null && Option.isSome(native))
            kind = native.value.kind ?? null
          // Validate the entire chain even after finding an observed kind.
          if (current.reset === undefined) break
          successor = current.session
          id = current.reset.previousSessionId
        }
        kinds.set(head.sessionId, kind)
      }
      return kinds
    })
    const listResets = Effect.fn("ConnectionCommands.listResets")(function* (
      machineId: P.MachineId,
      raw: typeof ResetList.Type,
    ) {
      const input = yield* M.decode(ResetList, raw)
      yield* store.authorize(machineId, input.identity)
      const rows = yield* read(() =>
        store.db
          .select()
          .from(T.sessions)
          .where(
            and(
              eq(T.sessions.machineId, machineId),
              eq(T.sessions.ended, false),
              input.after === undefined
                ? undefined
                : gt(T.sessions.sessionId, input.after),
              sql`json_extract(${T.sessions.snapshot}, '$.reset.operationId') IS NOT NULL`,
              sql`NOT EXISTS (SELECT 1 FROM connection_reset_pages
          WHERE head_session_id = ${T.sessions.sessionId}
          AND head_operation_id = json_extract(${T.sessions.snapshot}, '$.reset.operationId')
          AND cursor_session_id = ${T.sessions.sessionId} AND claimed = 1)`,
            ),
          )
          .orderBy(T.sessions.sessionId)
          .limit(input.limit + 1),
      )
      const items = yield* Effect.forEach(
        rows.slice(0, input.limit),
        Effect.fnUntraced(function* (row) {
          const session = yield* parse(P.Session, row)
          const snapshot = yield* parseJson(
            Schema.Struct({ reset: P.ResetContext }),
            row.snapshot,
          )
          return { session, reset: snapshot.reset }
        }),
      )
      const targets = yield* targetsFor(items.map((item) => item.session))
      const kinds = yield* resetKindsFor(items.map((item) => item.session))
      return ResetListResult.make({
        items: items.map((item) => ({
          ...item,
          target: targets.get(item.session.threadId) ?? null,
          kind: kinds.get(item.session.sessionId) ?? null,
        })),
        next:
          rows.length > input.limit
            ? (items.at(-1)?.session.sessionId ?? null)
            : null,
      })
    })
    const machineReset = (peek: boolean) =>
      Effect.fn("ConnectionCommands.machineReset")(function* (
        machineId: P.MachineId,
        raw: typeof MachineReset.Type,
      ) {
        const input = yield* M.decode(MachineReset, raw)
        yield* store.authorize(machineId, input.identity)
        const session = yield* store.session(input.sessionId)
        if (session.machineId !== machineId)
          return yield* new ExecutionError({ reason: "WrongMachine" })
        if (session.ended)
          return yield* new ExecutionError({ reason: "RevisionConflict" })
        const target =
          (yield* targetsFor([session])).get(session.threadId) ?? null
        if (!peek && target === null)
          return yield* new ExecutionError({ reason: "UnavailableCapability" })
        const scope = target ?? {
          workspaceId: "chad.reset",
          connectionId: session.threadId,
          threadId: session.threadId,
          actorId: "reconciliation",
        }
        const grant = sql`EXISTS (SELECT 1 FROM execution_machines WHERE machine_id = ${machineId}
        AND incarnation_id = ${input.identity.incarnationId} AND revoked = 0) AND ${peek ? sql`1` : executionAllowedSql}`
        return yield* resetPage(
          machineId,
          {
            ...scope,
            sessionId: input.sessionId,
            operationId: input.operationId,
            ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
          },
          session,
          grant,
          peek,
        )
      })
    return Commands.of({
      authorize,
      claim,
      current,
      continueSecret,
      claimReset,
      listResets,
      peekReset: machineReset(true),
      claimMachineReset: machineReset(false),
    })
  }),
).pipe(Layer.provide(D1ExecutionStore.layer))

export const secretContinuationD1Layer = Layer.effect(
  SecretContinuation,
  Effect.gen(function* () {
    const store = yield* D1ExecutionStore
    const authority = yield* PluginTurns
    const admit = Effect.fn("SecretContinuation.admit")(function* (
      raw: typeof GuardedSecret.Type,
    ) {
      const input = yield* M.decode(GuardedSecret, raw)
      if (input.machineId !== input.connectorId)
        return yield* new ExecutionError({ reason: "WrongMachine" })
      const target = targetOf(input)
      const connector = {
        workspaceId: input.workspaceId,
        connectorId: input.connectorId,
      }
      const current = yield* authority.gatewayCurrent(connector, target)
      if ((yield* store.machine(input.machineId)).safe.revoked)
        return yield* new ExecutionError({ reason: "Forbidden" })
      const key = {
        workspaceId: input.workspaceId,
        connectionId: input.connectionId,
        eventId: input.eventId,
      }
      const fingerprint = yield* identity({
        ...target,
        connectorId: input.connectorId,
        eventId: input.eventId,
        name: input.name,
        tag: input.tag,
        reloaded: input.reloaded,
      })
      const saved = yield* read(() =>
        store.db
          .select()
          .from(secretContinuations)
          .where(
            and(
              eq(secretContinuations.workspaceId, key.workspaceId),
              eq(secretContinuations.connectionId, key.connectionId),
              eq(secretContinuations.eventId, key.eventId),
            ),
          )
          .limit(1),
      )
      const previous = saved[0]
      if (previous !== undefined) {
        if (previous.identity !== fingerprint)
          return yield* new ExecutionError({ reason: "RequestConflict" })
        if (current !== null && previous.canonicalThreadId !== current.threadId)
          return yield* new ExecutionError({ reason: "Forbidden" })
        if (previous.requestKey === null) return rejected
        const request = yield* store.request(
          yield* M.decode(P.RequestKey, previous.requestKey, "corrupt_store"),
        )
        const owner = yield* store.session(request.work.sessionId)
        if (owner.threadId !== previous.canonicalThreadId)
          return yield* new ExecutionError({ reason: "Forbidden" })
        return SecretResult.members[1].make({
          accepted: true,
          request: request.work,
        })
      }
      const reject = Effect.gen(function* () {
        const rows = yield* read(() =>
          store.db
            .insert(secretContinuations)
            .select(
              sql`SELECT ${key.workspaceId}, ${key.connectionId}, ${key.eventId},
              ${input.machineId}, ${input.threadId}, ${input.actorId}, ${fingerprint},
              NULL, ${input.canonicalThreadId}, NULL
              WHERE ${permission(connector, target)}`,
            )
            .returning(),
        )
        if (rows[0] === undefined)
          return yield* new ExecutionError({ reason: "Forbidden" })
        return rejected
      })
      if (
        current === null ||
        current.sessionId !== input.sessionId ||
        current.threadId !== input.canonicalThreadId ||
        current.machineId !== input.machineId
      )
        return yield* reject
      const snapshot = yield* store.snapshotState(current.sessionId)
      const native = yield* parse(
        Schema.Struct({ sourceSessionId: Schema.optionalKey(P.SessionId) }),
        snapshot.nativeState ?? {},
      )
      const legacyTag = Schema.is(
        Schema.String.check(Schema.isPattern(/^[0-9a-f]{12}$/)),
      )(input.tag)
      const matchesCanonical =
        input.tag === current.sessionId ||
        (legacyTag && input.tag === tagOf(current.sessionId))
      let matchesSource = false
      const sourceSessionId = native.sourceSessionId
      if (
        !matchesCanonical &&
        legacyTag &&
        sourceSessionId !== undefined &&
        input.tag === tagOf(sourceSessionId)
      ) {
        const proofs = yield* read(() =>
          store.db
            .select()
            .from(sourceReceipts)
            .where(
              and(
                eq(sourceReceipts.workspaceId, input.workspaceId),
                eq(sourceReceipts.kind, "sessions"),
                eq(sourceReceipts.sourceKey, sourceSessionId),
                eq(sourceReceipts.sessionId, current.sessionId),
              ),
            )
            .limit(1),
        )
        const proof = proofs[0]
        if (proof !== undefined) {
          const original = yield* parseJson(
            Schema.Struct({
              nativeState: Schema.Struct({ sourceSessionId: P.SessionId }),
            }),
            proof.value,
          )
          matchesSource =
            original.nativeState.sourceSessionId === sourceSessionId
        }
      }
      if (!matchesCanonical && !matchesSource) return yield* reject
      const digest = yield* identity([
        input.workspaceId,
        input.connectionId,
        input.eventId,
      ])
      const requestKey = P.RequestKey.make(`secret:${digest}`)
      const turnId = P.TurnId.make(`secret-turn:${digest}`)
      const source = C.ChatSource.make({
        version: 1,
        connection: input.connectionId,
        platform: "discord",
        threadId: input.threadId,
        messageId: input.eventId,
        actorId: input.actorId,
        attachments: [],
      })
      const request = P.WorkRequest.make({
        sessionId: current.sessionId,
        requestKey,
        turnId,
        createdAt: yield* store.runtime.now,
        payload: {
          _tag: "Plugin",
          plugin: "request-secret",
          input: { label: SecretMessages.savedLabel, source },
        },
      })
      const prompt = SecretMessages.secretSavedPrompt(
        input.name,
        input.reloaded,
      )
      yield* store.commit(
        current,
        [
          sql`INSERT INTO execution_requests (request_key,session_id,turn_id,payload,prompt,state,created_at,admission_sequence)
        VALUES (${requestKey},${current.sessionId},${turnId},${canonical(request.payload)},${prompt},
        'Pending',${request.createdAt},${current.revision + 1})`,
          sql`INSERT INTO connection_secret_continuations
        (workspace_id,connection_id,event_id,machine_id,thread_id,actor_id,identity,session_id,canonical_thread_id,request_key)
        VALUES (${key.workspaceId},${key.connectionId},${key.eventId},${input.machineId},${input.threadId},${input.actorId},
        ${fingerprint},${current.sessionId},${current.threadId},${requestKey})`,
        ],
        undefined,
        sql`${permission(connector, target)} AND EXISTS (
          SELECT 1 FROM execution_machines WHERE machine_id = ${input.machineId} AND revoked = 0
        )`,
      )
      return SecretResult.members[1].make({ accepted: true, request })
    }, retryConflict)
    return SecretContinuation.of({ admit })
  }),
).pipe(Layer.provide(D1ExecutionStore.layer))

export const continuationD1Layer = secretContinuationD1Layer
