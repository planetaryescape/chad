import { Context, Effect, Schema, Semaphore } from "effect"
import { ChatThread } from "effect/chat"
import type { KeyValueStore } from "effect/persistence"
import { Alert, serializeAlert } from "./Alert.ts"

const workspaceKey = "sentry/alerts/v2"
const maxWorkspaceBytes = 1024 * 1024
const maxAlerts = 1000

const Announcement = Schema.Struct({
  thread: ChatThread.ChatThread,
  text: Schema.String,
})

const Receipt = Schema.Struct({
  alert: Alert,
  dispatch: Schema.Literals(["pending", "scheduled"]),
  // Absence means a historical receipt or admission with announcements disabled, never pending work.
  announcement: Schema.optionalKey(
    Schema.Struct({
      ...Announcement.fields,
      status: Schema.Literals(["pending", "handed-off"]),
    }),
  ),
})
type Receipt = typeof Receipt.Type

export const List = Schema.Struct({
  after: Schema.optionalKey(Alert.fields.deliveryId),
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
  ),
})

const Summary = Schema.Struct({
  ...Alert.fields,
  dispatch: Receipt.fields.dispatch,
})

export const Page = Schema.Struct({
  alerts: Schema.Array(Summary).check(Schema.isMaxLength(100)),
  next: Schema.NullOr(Alert.fields.deliveryId),
})
export type Page = typeof Page.Type

const Workspace = Schema.Struct({
  version: Schema.Literal(2),
  receipts: Schema.Array(Receipt).check(
    Schema.isMaxLength(maxAlerts),
    Schema.makeFilter(
      (receipts) =>
        new Set(receipts.map((receipt) => receipt.alert.deliveryId)).size ===
        receipts.length,
    ),
  ),
})

export class AdmissionUnavailable extends Schema.TaggedError<AdmissionUnavailable>()(
  "SentryAdmissionUnavailable",
  {
    reason: Schema.Literals([
      "invalid_input",
      "invalid_record",
      "storage_failure",
      "capacity",
      "not_found",
    ]),
  },
) {}

export class DeliveryConflict extends Schema.TaggedError<DeliveryConflict>()(
  "SentryDeliveryConflict",
  {},
) {}

export interface AdmissionResult {
  readonly status: "accepted" | "duplicate"
  readonly alert: Alert
}

export class Admission extends Context.Service<
  Admission,
  {
    readonly admit: (
      input: unknown,
      /** Transient webhook evidence, never saved or included in durable announcements. */
      title?: string,
    ) => Effect.Effect<AdmissionResult, AdmissionUnavailable | DeliveryConflict>
    readonly read: Effect.Effect<ReadonlyArray<Alert>, AdmissionUnavailable>
    readonly pending: Effect.Effect<ReadonlyArray<Alert>, AdmissionUnavailable>
    readonly pendingAnnouncements: Effect.Effect<
      ReadonlyArray<typeof Announcement.Type & { readonly eventId: string }>,
      AdmissionUnavailable
    >
    readonly markAnnounced: (
      deliveryId: string,
    ) => Effect.Effect<void, AdmissionUnavailable>
    readonly list: (input: unknown) => Effect.Effect<Page, AdmissionUnavailable>
    readonly markScheduled: (
      deliveryId: string,
    ) => Effect.Effect<void, AdmissionUnavailable>
  }
>()("chad/plugins/sentry/Admission") {}

/** Atomically saves accepted metadata and its optional immutable, title-free announcement intent. */
export const makeAdmission = Effect.fnUntraced(function* (
  store: Pick<KeyValueStore.KeyValueStore, "get" | "set">,
  prepareAnnouncement?: (alert: Alert) => typeof Announcement.Type,
) {
  const semaphore = yield* Semaphore.make(1)
  const storageFailure = () =>
    new AdmissionUnavailable({ reason: "storage_failure" })
  const invalidRecord = () =>
    new AdmissionUnavailable({ reason: "invalid_record" })

  const readWorkspace = Effect.gen(function* () {
    const value = yield* store
      .get(workspaceKey)
      .pipe(Effect.mapError(storageFailure))
    if (value === undefined) return []
    if (Buffer.byteLength(value, "utf8") > maxWorkspaceBytes) {
      return yield* invalidRecord()
    }
    const workspace = yield* Schema.decodeEffect(
      Schema.fromJsonString(Workspace),
      { onExcessProperty: "error" },
    )(value).pipe(Effect.mapError(invalidRecord))
    return workspace.receipts
  })

  const writeWorkspace = Effect.fnUntraced(function* (
    receipts: ReadonlyArray<Receipt>,
  ) {
    const value = JSON.stringify({ version: 2, receipts })
    if (
      receipts.length > maxAlerts ||
      Buffer.byteLength(value, "utf8") > maxWorkspaceBytes
    ) {
      return yield* new AdmissionUnavailable({ reason: "capacity" })
    }
    yield* store.set(workspaceKey, value).pipe(Effect.mapError(storageFailure))
  })

  const admit = Effect.fnUntraced(function* (
    input: unknown,
  ): Effect.fn.Return<
    AdmissionResult,
    AdmissionUnavailable | DeliveryConflict
  > {
    const alert = yield* Schema.decodeUnknownEffect(Alert, {
      onExcessProperty: "error",
    })(input).pipe(
      Effect.mapError(
        () => new AdmissionUnavailable({ reason: "invalid_input" }),
      ),
    )
    const receipts = yield* readWorkspace
    const existing = receipts.find(
      (entry) => entry.alert.deliveryId === alert.deliveryId,
    )
    if (existing !== undefined) {
      if (serializeAlert(existing.alert) !== serializeAlert(alert)) {
        return yield* new DeliveryConflict({})
      }
      return { status: "duplicate", alert: existing.alert }
    }
    const announcement = prepareAnnouncement?.(alert)
    yield* writeWorkspace([
      ...receipts,
      {
        alert,
        dispatch: "pending",
        ...(announcement === undefined
          ? {}
          : { announcement: { ...announcement, status: "pending" as const } }),
      },
    ])
    return { status: "accepted", alert }
  }, semaphore.withPermits(1))

  const read = readWorkspace.pipe(
    Effect.map((receipts) => receipts.map((receipt) => receipt.alert)),
    semaphore.withPermits(1),
  )
  const pending = readWorkspace.pipe(
    Effect.map((receipts) =>
      receipts
        .filter((receipt) => receipt.dispatch === "pending")
        .map((receipt) => receipt.alert),
    ),
    semaphore.withPermits(1),
  )
  const pendingAnnouncements = readWorkspace.pipe(
    Effect.map((receipts) =>
      receipts.flatMap((receipt) =>
        receipt.announcement?.status === "pending"
          ? [
              {
                eventId: receipt.alert.deliveryId,
                thread: receipt.announcement.thread,
                text: receipt.announcement.text,
              },
            ]
          : [],
      ),
    ),
    semaphore.withPermits(1),
  )
  const markAnnounced = Effect.fnUntraced(function* (deliveryId: string) {
    const receipts = yield* readWorkspace
    const receipt = receipts.find(
      (entry) => entry.alert.deliveryId === deliveryId,
    )
    if (receipt === undefined) {
      return yield* new AdmissionUnavailable({ reason: "not_found" })
    }
    if (receipt.announcement?.status !== "pending") return
    yield* writeWorkspace(
      receipts.map((entry): Receipt =>
        entry.alert.deliveryId === deliveryId &&
        entry.announcement !== undefined
          ? {
              ...entry,
              announcement: { ...entry.announcement, status: "handed-off" },
            }
          : entry,
      ),
    )
  }, semaphore.withPermits(1))
  const markScheduled = Effect.fnUntraced(function* (input: string) {
    const deliveryId = yield* Schema.decodeEffect(Alert.fields.deliveryId)(
      input,
    ).pipe(
      Effect.mapError(
        () => new AdmissionUnavailable({ reason: "invalid_input" }),
      ),
    )
    const receipts = yield* readWorkspace
    const receipt = receipts.find(
      (entry) => entry.alert.deliveryId === deliveryId,
    )
    if (receipt === undefined) {
      return yield* new AdmissionUnavailable({ reason: "not_found" })
    }
    if (receipt.dispatch === "scheduled") return
    yield* writeWorkspace(
      receipts.map((entry): Receipt =>
        entry.alert.deliveryId === deliveryId
          ? { ...entry, dispatch: "scheduled" }
          : entry,
      ),
    )
  }, semaphore.withPermits(1))

  const list = Effect.fnUntraced(function* (
    input: unknown,
  ): Effect.fn.Return<Page, AdmissionUnavailable> {
    const query = yield* Schema.decodeUnknownEffect(List, {
      onExcessProperty: "error",
    })(input).pipe(
      Effect.mapError(
        () => new AdmissionUnavailable({ reason: "invalid_input" }),
      ),
    )
    const receipts = yield* readWorkspace
    const after = query.after
    const ordered = [...receipts].sort(
      (a, b) =>
        b.alert.observedAt - a.alert.observedAt ||
        a.alert.deliveryId.localeCompare(b.alert.deliveryId),
    )
    const cursor =
      after === undefined
        ? -1
        : ordered.findIndex((receipt) => receipt.alert.deliveryId === after)
    if (after !== undefined && cursor === -1) {
      return yield* new AdmissionUnavailable({ reason: "invalid_input" })
    }
    const remaining = ordered.slice(cursor + 1)
    const limit = query.limit ?? 100
    const alerts = remaining
      .slice(0, limit)
      .map((receipt) => ({ ...receipt.alert, dispatch: receipt.dispatch }))
    return {
      alerts,
      next:
        remaining.length > limit ? (alerts.at(-1)?.deliveryId ?? null) : null,
    }
  }, semaphore.withPermits(1))

  return Admission.of({
    admit,
    read,
    pending,
    pendingAnnouncements,
    markAnnounced,
    markScheduled,
    list,
  })
})
