import { and, eq, gt, lte, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Clock, Context, Effect, Layer, Redacted, Schema } from "effect"
import { CredentialCrypto } from "../auth/Authentication.ts"
import { D1Binding } from "../storage/D1.ts"
import {
  Digest,
  PairInput,
  RecordingError,
  RecordingId,
  maxPendingPairs,
  pairLifetimeMs,
} from "./Model.ts"
import { recordingDevices, recordingPairRate } from "./schema.ts"

const DeviceRow = Schema.Struct({
  id: RecordingId,
  tokenHash: Digest,
  deviceName: Schema.String,
  state: Schema.Literals(["pending", "approved", "revoked"]),
  expiresAt: Schema.Number,
})
type DeviceRow = typeof DeviceRow.Type
type PairInput = typeof PairInput.Type
type DeviceStatus = "pending" | "approved" | "revoked" | "expired"
type Detail = {
  readonly id: string
  readonly deviceName: string
  readonly state: DeviceStatus
  readonly expiresAt: number
}

export class DevicesRuntime extends Context.Service<
  DevicesRuntime,
  {
    readonly now: Effect.Effect<number>
    readonly id: Effect.Effect<string>
  }
>()("chad/cloud/recordings/DevicesRuntime") {
  static readonly live = Layer.succeed(DevicesRuntime, {
    now: Clock.currentTimeMillis,
    id: Effect.sync(() => crypto.randomUUID()),
  })
}

export class Devices extends Context.Service<
  Devices,
  {
    readonly begin: (
      input: PairInput,
    ) => Effect.Effect<
      { readonly id: string; readonly expiresAt: number },
      RecordingError
    >
    readonly status: (
      id: string,
      token: Redacted.Redacted<string>,
    ) => Effect.Effect<{ readonly state: DeviceStatus }, RecordingError>
    readonly approve: (id: string) => Effect.Effect<void, RecordingError>
    readonly authenticate: (
      id: string,
      token: Redacted.Redacted<string>,
    ) => Effect.Effect<void, RecordingError>
    readonly revoke: (
      id: string,
      token: Redacted.Redacted<string>,
    ) => Effect.Effect<void, RecordingError>
    readonly pairingDetail: (
      id: string,
    ) => Effect.Effect<Detail, RecordingError>
  }
>()("chad/cloud/recordings/Devices") {
  static readonly layer = Layer.effect(
    Devices,
    Effect.gen(function* () {
      const db = drizzle(yield* D1Binding)
      const crypto = yield* CredentialCrypto
      const runtime = yield* DevicesRuntime
      const storageFailure = () => new RecordingError({ reason: "unavailable" })
      const stateAt = (row: DeviceRow, now: number): DeviceStatus =>
        row.state === "pending" && row.expiresAt <= now ? "expired" : row.state

      const find = Effect.fn("RecordingDevices.find")(function* (id: string) {
        if (!Schema.is(RecordingId)(id)) {
          return yield* new RecordingError({ reason: "not_found" })
        }
        const raw = yield* Effect.tryPromise({
          try: () =>
            db
              .select({
                id: recordingDevices.id,
                tokenHash: recordingDevices.tokenHash,
                deviceName: recordingDevices.deviceName,
                state: recordingDevices.state,
                expiresAt: recordingDevices.expiresAt,
              })
              .from(recordingDevices)
              .where(eq(recordingDevices.id, id))
              .get(),
          catch: storageFailure,
        })
        if (raw === undefined) return undefined
        return yield* Schema.decodeUnknownEffect(DeviceRow)(raw).pipe(
          Effect.mapError(storageFailure),
        )
      })

      const verified = Effect.fn("RecordingDevices.verify")(function* (
        id: string,
        token: Redacted.Redacted<string>,
      ) {
        const row = yield* find(id).pipe(
          Effect.catchTag("RecordingError", (error) =>
            error.reason === "not_found"
              ? Effect.fail(new RecordingError({ reason: "unauthorized" }))
              : Effect.fail(error),
          ),
        )
        const hash = yield* crypto
          .hash(token)
          .pipe(Effect.mapError(storageFailure))
        if (row === undefined || !crypto.matches(row.tokenHash, hash)) {
          return yield* new RecordingError({ reason: "unauthorized" })
        }
        return row
      })

      return Devices.of({
        begin: Effect.fn("RecordingDevices.begin")(function* (input) {
          const valid = yield* Schema.decodeUnknownEffect(PairInput)(
            input,
          ).pipe(
            Effect.mapError(() => new RecordingError({ reason: "invalid" })),
          )
          const now = yield* runtime.now
          const id = yield* runtime.id
          if (!Schema.is(RecordingId)(id)) return yield* storageFailure()
          const expiresAt = now + pairLifetimeMs
          const result = yield* Effect.tryPromise({
            try: () =>
              db.batch([
                db
                  .delete(recordingDevices)
                  .where(
                    and(
                      eq(recordingDevices.state, "pending"),
                      lte(
                        recordingDevices.expiresAt,
                        now - 24 * 60 * 60 * 1000,
                      ),
                    ),
                  ),
                db
                  .insert(recordingPairRate)
                  .values({
                    id: 1,
                    windowStartedAt: now,
                    attempts: 1,
                    lastAttemptId: id,
                  })
                  .onConflictDoUpdate({
                    target: recordingPairRate.id,
                    set: {
                      windowStartedAt: sql`CASE WHEN ${now} >= ${recordingPairRate.windowStartedAt} + 60000 THEN ${now} ELSE ${recordingPairRate.windowStartedAt} END`,
                      attempts: sql`CASE WHEN ${now} >= ${recordingPairRate.windowStartedAt} + 60000 THEN 1 ELSE ${recordingPairRate.attempts} + 1 END`,
                      lastAttemptId: id,
                    },
                    setWhere: sql`${now} >= ${recordingPairRate.windowStartedAt} + 60000 OR ${recordingPairRate.attempts} < 10`,
                  }),
                db
                  .insert(recordingDevices)
                  .select(
                    sql`SELECT ${id}, ${valid.tokenHash}, ${valid.deviceName}, 'pending', ${now}, ${expiresAt}, NULL, NULL
                   WHERE EXISTS (SELECT 1 FROM ${recordingPairRate} WHERE id = 1 AND last_attempt_id = ${id})
                     AND (SELECT COUNT(*) FROM ${recordingDevices} WHERE state = 'pending' AND expires_at > ${now}) < ${maxPendingPairs}`,
                  )
                  .onConflictDoNothing()
                  .returning({ id: recordingDevices.id }),
              ]),
            catch: storageFailure,
          })
          const inserted = yield* Schema.decodeUnknownEffect(
            Schema.Array(Schema.Struct({ id: RecordingId })),
          )(result[2]).pipe(Effect.mapError(storageFailure))
          if (inserted.length !== 1) {
            return yield* new RecordingError({ reason: "rate_limited" })
          }
          return { id, expiresAt }
        }),
        status: Effect.fn("RecordingDevices.status")(function* (id, token) {
          const row = yield* verified(id, token)
          return { state: stateAt(row, yield* runtime.now) }
        }),
        approve: Effect.fn("RecordingDevices.approve")(function* (id) {
          if (!Schema.is(RecordingId)(id))
            return yield* new RecordingError({ reason: "not_found" })
          const now = yield* runtime.now
          const result = yield* Effect.tryPromise({
            try: () =>
              db
                .update(recordingDevices)
                .set({ state: "approved", approvedAt: now })
                .where(
                  and(
                    eq(recordingDevices.id, id),
                    eq(recordingDevices.state, "pending"),
                    gt(recordingDevices.expiresAt, now),
                  ),
                )
                .returning({ id: recordingDevices.id }),
            catch: storageFailure,
          })
          const rows = yield* Schema.decodeUnknownEffect(
            Schema.Array(Schema.Struct({ id: RecordingId })),
          )(result).pipe(Effect.mapError(storageFailure))
          if (rows.length !== 1)
            return yield* new RecordingError({ reason: "conflict" })
        }),
        authenticate: Effect.fn("RecordingDevices.authenticate")(
          function* (id, token) {
            const row = yield* verified(id, token)
            if (row.state !== "approved")
              return yield* new RecordingError({ reason: "unauthorized" })
          },
        ),
        revoke: Effect.fn("RecordingDevices.revoke")(function* (id, token) {
          const row = yield* verified(id, token)
          if (row.state !== "approved")
            return yield* new RecordingError({ reason: "unauthorized" })
          const now = yield* runtime.now
          const result = yield* Effect.tryPromise({
            try: () =>
              db
                .update(recordingDevices)
                .set({ state: "revoked", revokedAt: now })
                .where(
                  and(
                    eq(recordingDevices.id, id),
                    eq(recordingDevices.state, "approved"),
                    eq(recordingDevices.tokenHash, row.tokenHash),
                  ),
                )
                .returning({ id: recordingDevices.id }),
            catch: storageFailure,
          })
          const rows = yield* Schema.decodeUnknownEffect(
            Schema.Array(Schema.Struct({ id: RecordingId })),
          )(result).pipe(Effect.mapError(storageFailure))
          if (rows.length !== 1)
            return yield* new RecordingError({ reason: "unauthorized" })
        }),
        pairingDetail: Effect.fn("RecordingDevices.pairingDetail")(
          function* (id) {
            const row = yield* find(id)
            if (row === undefined)
              return yield* new RecordingError({ reason: "not_found" })
            return {
              id: row.id,
              deviceName: row.deviceName,
              state: stateAt(row, yield* runtime.now),
              expiresAt: row.expiresAt,
            }
          },
        ),
      })
    }),
  )
}
