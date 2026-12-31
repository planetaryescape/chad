import { and, eq, lte, sql } from "drizzle-orm"
import { Clock, Context, Effect, Layer, Redacted, Schema } from "effect"
import { D1ExecutionStore, canonical, read } from "../execution/D1Store.ts"
import * as P from "../execution/Protocol.ts"
import { CredentialCrypto } from "./Authentication.ts"
import { workerPairRate, workerPairs } from "./schema.ts"

export const PairId = Schema.String.check(
  Schema.isPattern(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  ),
)
export const PairCode = Schema.String.check(Schema.isPattern(/^[0-9A-F]{8}$/))
// Keep the pairing wire schema independent of persistence implementation modules.
const ConnectorIdentifier = Schema.NonEmptyString.check(Schema.isMaxLength(256))
export const ConnectorScope = Schema.Struct({
  workspaceId: ConnectorIdentifier,
  connectionId: ConnectorIdentifier,
  ownershipGeneration: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  ),
})
export const BeginWorkerPair = Schema.Struct({
  id: PairId,
  machineId: P.MachineId,
  name: P.RegisterMachineInput.fields.name,
  capabilities: P.Capabilities,
  connector: Schema.optionalKey(ConnectorScope),
  credentialHash: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
})
export type BeginWorkerPair = typeof BeginWorkerPair.Type
export const WorkerPairTarget = Schema.Struct({ id: PairId })
export const WorkerPairDecision = Schema.Struct({
  id: PairId,
  expectedRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
})
export const ApproveWorkerPair = Schema.Struct({
  ...WorkerPairDecision.fields,
  capabilities: P.Capabilities,
  connector: Schema.optionalKey(ConnectorScope),
})
export const WorkerPair = Schema.Struct({
  id: PairId,
  code: PairCode,
  machineId: P.MachineId,
  name: P.RegisterMachineInput.fields.name,
  capabilities: P.Capabilities,
  approvedCapabilities: P.Capabilities,
  connector: Schema.optionalKey(ConnectorScope),
  clientId: Schema.optionalKey(Schema.String),
  state: Schema.Literals([
    "Pending",
    "Approved",
    "Collected",
    "Denied",
    "Expired",
  ]),
  expiresAt: P.Timestamp,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
})
export type WorkerPair = typeof WorkerPair.Type
const Row = Schema.Struct({
  ...WorkerPair.fields,
  state: Schema.Literals(["Pending", "Approved", "Collected", "Denied"]),
  capabilities: Schema.fromJsonString(P.Capabilities),
  approvedCapabilities: Schema.fromJsonString(P.Capabilities),
  credentialHash: BeginWorkerPair.fields.credentialHash,
  connector: Schema.NullOr(Schema.fromJsonString(ConnectorScope)),
})
type Row = typeof Row.Type

export class WorkerPairError extends Schema.TaggedError<WorkerPairError>()(
  "WorkerPairError",
  {
    reason: Schema.Literals([
      "invalid_input",
      "not_found",
      "conflict",
      "unauthenticated",
      "rate_limited",
      "unavailable",
    ]),
  },
) {}

export class WorkerPairing extends Context.Service<
  WorkerPairing,
  {
    readonly begin: (
      input: BeginWorkerPair,
    ) => Effect.Effect<WorkerPair, WorkerPairError>
    readonly collect: (
      id: string,
      token: Redacted.Redacted<string>,
    ) => Effect.Effect<WorkerPair, WorkerPairError>
    readonly review: (
      code: string,
    ) => Effect.Effect<WorkerPair, WorkerPairError>
    readonly approve: (
      input: typeof ApproveWorkerPair.Type,
    ) => Effect.Effect<WorkerPair, WorkerPairError>
    readonly deny: (
      input: typeof WorkerPairDecision.Type,
    ) => Effect.Effect<WorkerPair, WorkerPairError>
    readonly contact: (
      clientId: string,
      machineId: P.MachineId,
    ) => Effect.Effect<void, WorkerPairError>
  }
>()("chad/cloud/auth/WorkerPairing") {
  static readonly layer = Layer.effect(
    WorkerPairing,
    Effect.gen(function* () {
      const store = yield* D1ExecutionStore
      const { db } = store
      const crypto = yield* CredentialCrypto
      const unavailable = () => new WorkerPairError({ reason: "unavailable" })
      const query = <A>(operation: () => PromiseLike<A>) =>
        read(operation).pipe(
          Effect.mapError(
            (error) =>
              new WorkerPairError({
                reason:
                  error._tag === "ExecutionError" ? "conflict" : "unavailable",
              }),
          ),
        )
      const atomic = (statements: Parameters<typeof store.atomic>[0]) =>
        store.atomic(statements).pipe(
          Effect.mapError(
            (error) =>
              new WorkerPairError({
                reason:
                  error._tag === "ExecutionError" ? "conflict" : "unavailable",
              }),
          ),
        )
      const find = Effect.fn("WorkerPairing.find")(function* (id: string) {
        const row = yield* query(() =>
          db.select().from(workerPairs).where(eq(workerPairs.id, id)).get(),
        )
        if (row === undefined) return undefined
        return yield* Schema.decodeUnknownEffect(Row)(row).pipe(
          Effect.mapError(unavailable),
        )
      })
      const required = Effect.fn("WorkerPairing.required")(function* (
        id: string,
      ) {
        const row = yield* find(id)
        if (row === undefined)
          return yield* new WorkerPairError({ reason: "not_found" })
        return row
      })
      const detail = Effect.fnUntraced(function* (row: Row) {
        const now = yield* Clock.currentTimeMillis
        const { credentialHash: _, connector, ...value } = row
        return {
          ...value,
          ...(connector === null ? {} : { connector }),
          ...(connector !== null && row.state === "Collected"
            ? { clientId: `connector-${row.id}` }
            : {}),
          state:
            (row.state === "Pending" || row.state === "Approved") &&
            now >= row.expiresAt
              ? ("Expired" as const)
              : row.state,
        }
      })

      return WorkerPairing.of({
        begin: Effect.fn("WorkerPairing.begin")(function* (input) {
          if (input.connector !== undefined && input.capabilities.length !== 0)
            return yield* new WorkerPairError({ reason: "invalid_input" })
          const existing = yield* find(input.id)
          if (existing !== undefined) {
            if (
              existing.machineId !== input.machineId ||
              existing.name !== input.name ||
              canonical(existing.connector) !==
                canonical(input.connector ?? null) ||
              canonical(existing.capabilities) !==
                canonical(input.capabilities) ||
              !crypto.matches(existing.credentialHash, input.credentialHash)
            )
              return yield* new WorkerPairError({ reason: "conflict" })
            return yield* detail(existing)
          }
          const now = yield* Clock.currentTimeMillis
          const code = input.id.replaceAll("-", "").slice(0, 8).toUpperCase()
          yield* query(() =>
            db.batch([
              db.delete(workerPairs).where(
                and(
                  lte(workerPairs.expiresAt, now - 86_400_000),
                  sql`${workerPairs.state} <> 'Collected'`,
                  // Connector requests retain their immutable reviewed identity,
                  // including expired/denied scopes, just like collected pairs.
                  sql`${workerPairs.connector} IS NULL`,
                ),
              ),
              db
                .insert(workerPairRate)
                .values({
                  id: 1,
                  windowStartedAt: now,
                  attempts: 1,
                  lastAttemptId: input.id,
                })
                .onConflictDoUpdate({
                  target: workerPairRate.id,
                  set: {
                    windowStartedAt: sql`CASE WHEN ${now} >= ${workerPairRate.windowStartedAt} + 60000 THEN ${now} ELSE ${workerPairRate.windowStartedAt} END`,
                    attempts: sql`CASE WHEN ${now} >= ${workerPairRate.windowStartedAt} + 60000 THEN 1 ELSE ${workerPairRate.attempts} + 1 END`,
                    lastAttemptId: input.id,
                  },
                  setWhere: sql`${now} >= ${workerPairRate.windowStartedAt} + 60000 OR ${workerPairRate.attempts} < 10`,
                }),
              db
                .insert(workerPairs)
                .select(
                  sql`SELECT ${input.id}, ${code}, ${input.machineId}, ${input.name}, ${canonical(input.capabilities)}, '[]', ${input.credentialHash}, 'Pending', ${now + 600000}, 1, ${input.connector === undefined ? null : canonical(input.connector)}
            WHERE EXISTS (SELECT 1 FROM worker_pair_rate WHERE id = 1 AND last_attempt_id = ${input.id})
            AND (SELECT COUNT(*) FROM worker_pairs WHERE state IN ('Pending', 'Approved') AND expires_at > ${now}) < 20`,
                )
                .onConflictDoNothing(),
            ]),
          )
          const saved = yield* find(input.id)
          if (saved === undefined)
            return yield* new WorkerPairError({ reason: "rate_limited" })
          if (
            !crypto.matches(saved.credentialHash, input.credentialHash) ||
            saved.machineId !== input.machineId ||
            saved.name !== input.name ||
            canonical(saved.connector) !== canonical(input.connector ?? null) ||
            canonical(saved.capabilities) !== canonical(input.capabilities)
          )
            return yield* new WorkerPairError({ reason: "conflict" })
          return yield* detail(saved)
        }),
        review: Effect.fn("WorkerPairing.review")(function* (code) {
          const row = yield* query(() =>
            db
              .select()
              .from(workerPairs)
              .where(eq(workerPairs.code, code))
              .get(),
          )
          if (row === undefined)
            return yield* new WorkerPairError({ reason: "not_found" })
          return yield* detail(
            yield* Schema.decodeUnknownEffect(Row)(row).pipe(
              Effect.mapError(unavailable),
            ),
          )
        }),
        approve: Effect.fn("WorkerPairing.approve")(function* (input) {
          const row = yield* required(input.id)
          if (
            canonical(row.connector) !== canonical(input.connector ?? null) ||
            (row.connector !== null && input.capabilities.length !== 0) ||
            input.capabilities.some(
              (capability) => !row.capabilities.includes(capability),
            )
          )
            return yield* new WorkerPairError({ reason: "invalid_input" })
          if (
            (row.state === "Approved" || row.state === "Collected") &&
            input.expectedRevision === 1 &&
            canonical(row.approvedCapabilities) ===
              canonical(input.capabilities)
          )
            return yield* detail(row)
          const now = yield* Clock.currentTimeMillis
          const rows = yield* query(() =>
            db
              .update(workerPairs)
              .set({
                state: "Approved",
                approvedCapabilities: canonical(input.capabilities),
                revision: sql`${workerPairs.revision} + 1`,
              })
              .where(
                and(
                  eq(workerPairs.id, input.id),
                  eq(workerPairs.state, "Pending"),
                  eq(workerPairs.revision, input.expectedRevision),
                  sql`${workerPairs.expiresAt} > ${now}`,
                ),
              )
              .returning(),
          )
          if (rows.length !== 1)
            return yield* new WorkerPairError({ reason: "conflict" })
          return yield* detail(yield* required(input.id))
        }),
        deny: Effect.fn("WorkerPairing.deny")(function* (input) {
          const row = yield* required(input.id)
          if (row.state === "Denied" && input.expectedRevision === 1)
            return yield* detail(row)
          const now = yield* Clock.currentTimeMillis
          const rows = yield* query(() =>
            db
              .update(workerPairs)
              .set({
                state: "Denied",
                revision: sql`${workerPairs.revision} + 1`,
              })
              .where(
                and(
                  eq(workerPairs.id, input.id),
                  eq(workerPairs.state, "Pending"),
                  eq(workerPairs.revision, input.expectedRevision),
                  sql`${workerPairs.expiresAt} > ${now}`,
                ),
              )
              .returning(),
          )
          if (rows.length !== 1)
            return yield* new WorkerPairError({ reason: "conflict" })
          return yield* detail(yield* required(input.id))
        }),
        contact: Effect.fn("WorkerPairing.contact")(
          function* (clientId, machineId) {
            if (!clientId.startsWith("connector-")) return
            const row = yield* find(clientId.slice("connector-".length))
            if (
              row === undefined ||
              row.connector === null ||
              row.state !== "Collected" ||
              row.machineId !== machineId
            )
              return
            const now = yield* Clock.currentTimeMillis
            // Called only after the policy read has authorized the current tenure.
            // Recheck revocation in the write transaction, including an in-flight revoke.
            yield* atomic([
              sql`INSERT INTO execution_guards (key, valid) VALUES (9, CASE WHEN EXISTS (SELECT 1 FROM execution_machines WHERE machine_id = ${machineId} AND revoked = 0) AND EXISTS (SELECT 1 FROM client_credentials WHERE client_id = ${clientId} AND revoked = 0 AND expires_at > ${now}) THEN 1 ELSE 0 END)`,
              sql`DELETE FROM execution_guards WHERE key = 9`,
              sql`UPDATE execution_machines SET presence = 'Connected', last_seen_at = MAX(last_seen_at, ${now}), revision = revision + 1 WHERE machine_id = ${machineId}`,
            ]).pipe(
              Effect.mapError((error) =>
                error.reason === "conflict"
                  ? new WorkerPairError({ reason: "unauthenticated" })
                  : error,
              ),
            )
          },
        ),
        collect: Effect.fn("WorkerPairing.collect")(function* (id, token) {
          const row = yield* find(id)
          const received = yield* crypto
            .hash(token)
            .pipe(Effect.mapError(unavailable))
          if (
            row === undefined ||
            !crypto.matches(row.credentialHash, received)
          )
            return yield* new WorkerPairError({ reason: "unauthenticated" })
          const value = yield* detail(row)
          if (value.state !== "Approved") return value
          const now = yield* Clock.currentTimeMillis
          // The worker retains its own secret before beginning pairing. Collection
          // only installs its hash, so a lost reply never loses a server-minted key.
          yield* atomic([
            sql`INSERT INTO execution_guards (key, valid) VALUES (9, CASE WHEN EXISTS (SELECT 1 FROM worker_pairs WHERE id = ${id} AND state = 'Approved' AND revision = ${row.revision} AND expires_at > ${now}) THEN 1 ELSE 0 END)`,
            sql`DELETE FROM execution_guards WHERE key = 9`,
            sql`INSERT INTO execution_machines (machine_id, name, capabilities, credential_hash, presence, last_seen_at) VALUES (${row.machineId}, ${row.name}, ${canonical(row.approvedCapabilities)}, ${row.connector === null ? row.credentialHash : "connector-no-machine-credential"}, 'ContactLost', ${now})`,
            ...(row.connector === null
              ? []
              : [
                  sql`INSERT INTO client_credentials (client_id, name, credential_hash, grants, revoked, revoked_at, expires_at, revision, created_at, updated_at) VALUES (${`connector-${id}`}, ${row.name}, ${row.credentialHash}, ${canonical([{ _tag: "Connector", workspaceId: row.connector.workspaceId, connectorId: row.machineId, connectionIds: [row.connector.connectionId], ownershipGeneration: row.connector.ownershipGeneration }])}, 0, NULL, ${now + 365 * 86400000}, 1, ${now}, ${now})`,
                ]),
            sql`UPDATE worker_pairs SET state = 'Collected', revision = revision + 1 WHERE id = ${id}`,
          ]).pipe(
            Effect.catchTag("WorkerPairError", (error) =>
              Effect.gen(function* () {
                // Another collector may have committed while this request waited.
                // Only that completed transition is safe to acknowledge as a replay.
                const current = yield* required(id)
                if (current.state !== "Collected") return yield* error
              }),
            ),
          )
          return yield* detail(yield* required(id))
        }),
      })
    }),
  )
}
