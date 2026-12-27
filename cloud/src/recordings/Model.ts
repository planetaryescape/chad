import { Schema } from "effect"

export const RecordingId = Schema.String.check(
  Schema.isPattern(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  ),
)

export const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))

export const RecordingKind = Schema.Literals([
  "reminder",
  "note",
  "append",
  "memo",
])

export const PairInput = Schema.Struct({
  tokenHash: Digest,
  deviceName: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(100),
  ),
})

export const PairResponse = Schema.Struct({
  id: RecordingId,
  expiresAt: Schema.Number,
})

export const PairStatus = Schema.Struct({
  state: Schema.Literals(["pending", "approved", "revoked", "expired"]),
})

export const UploadReceipt = Schema.Struct({
  id: RecordingId,
  sha256: Digest,
  bytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  backedUpAt: Schema.Number,
})

export class RecordingError extends Schema.TaggedError<RecordingError>()(
  "RecordingError",
  {
    reason: Schema.Literals([
      "unauthorized",
      "forbidden",
      "invalid",
      "not_found",
      "conflict",
      "too_large",
      "rate_limited",
      "unavailable",
    ]),
  },
) {}

export const maxRecordingBytes = 64 * 1024 * 1024
export const pairLifetimeMs = 10 * 60 * 1000
export const maxPendingPairs = 20
