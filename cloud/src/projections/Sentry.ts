import { and, eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Context, Effect, Layer, Schema } from "effect"
import * as M from "../persistence/Model.ts"
import { PluginStore } from "../persistence/PluginStore.ts"
import { pluginRecords } from "../persistence/schema.ts"
import { D1Binding } from "../storage/D1.ts"

const pluginName = "sentry-alerts"
const workspaceKey = "sentry/alerts/v2"

const DeliveryId = Schema.String.check(
  Schema.isPattern(/^sentry-v1-[a-f0-9]{64}$/),
)
const Alert = Schema.Struct({
  source: Schema.Literal("sentry"),
  state: Schema.Literal("firing"),
  deliveryId: DeliveryId,
  fingerprint: Schema.String.check(Schema.isMaxLength(150)),
  organization: Schema.String.check(Schema.isBetweenLength(1, 80)),
  projectId: Schema.String.check(Schema.isBetweenLength(1, 20)),
  project: Schema.String.check(Schema.isBetweenLength(1, 80)),
  issueId: Schema.String.check(Schema.isBetweenLength(1, 20)),
  eventId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/)),
  observedAt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  level: Schema.Literals(["fatal", "error", "warning", "info", "debug"]),
  environment: Schema.String.check(Schema.isBetweenLength(1, 64)),
})
const Receipt = Schema.Struct({
  alert: Alert,
  dispatch: Schema.Literals(["pending", "scheduled"]),
})
const Workspace = Schema.Struct({
  version: Schema.Literal(2),
  receipts: Schema.Array(Receipt),
})

export const List = Schema.Struct({
  after: Schema.optionalKey(DeliveryId),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
})
export type List = typeof List.Type

export const Summary = Schema.Struct({
  ...Alert.fields,
  dispatch: Receipt.fields.dispatch,
})
export const Page = Schema.Struct({
  alerts: Schema.Array(Summary),
  next: Schema.NullOr(DeliveryId),
})
export type Page = typeof Page.Type

export class SentryProjectionError extends Schema.TaggedError<SentryProjectionError>()(
  "SentryProjectionError",
  {
    reason: Schema.Literals(["invalid_input", "not_configured", "unavailable"]),
  },
) {}

const ScopeRow = Schema.Struct({
  workspaceId: M.Identifier,
  scopeKind: Schema.Literals(["Workspace", "Machine"]),
  scopeOwner: M.Identifier,
})

const payloadText = (value: M.Payload | null): Effect.Effect<string | null> => {
  if (value === null) return Effect.succeed(null)
  if (value._tag === "Json") {
    return Effect.succeed(
      typeof value.content === "string" ? value.content : null,
    )
  }
  return Schema.decodeEffect(Schema.Uint8ArrayFromBase64)(value.base64).pipe(
    Effect.map((bytes) => new TextDecoder("utf-8").decode(bytes)),
    Effect.orElseSucceed(() => null),
  )
}

export class SentryProjection extends Context.Service<
  SentryProjection,
  {
    readonly list: (input: List) => Effect.Effect<Page, SentryProjectionError>
  }
>()("chad/cloud/projections/SentryProjection") {
  static readonly layer = Layer.effect(
    SentryProjection,
    Effect.gen(function* () {
      const db = drizzle(yield* D1Binding)
      const store = yield* PluginStore

      const list = Effect.fn("SentryProjection.list")(function* (raw: List) {
        const query = yield* Schema.decodeUnknownEffect(List, {
          onExcessProperty: "error",
        })(raw).pipe(
          Effect.mapError(
            () => new SentryProjectionError({ reason: "invalid_input" }),
          ),
        )
        const rows = yield* Effect.tryPromise({
          try: () =>
            db
              .select({
                workspaceId: pluginRecords.workspaceId,
                scopeKind: pluginRecords.scopeKind,
                scopeOwner: pluginRecords.scopeOwner,
              })
              .from(pluginRecords)
              .where(
                and(
                  eq(pluginRecords.plugin, pluginName),
                  eq(pluginRecords.key, workspaceKey),
                ),
              )
              .limit(32),
          catch: () => new SentryProjectionError({ reason: "unavailable" }),
        })
        const scopes = yield* Schema.decodeUnknownEffect(
          Schema.Array(ScopeRow),
        )(rows).pipe(
          Effect.mapError(
            () => new SentryProjectionError({ reason: "unavailable" }),
          ),
        )
        if (scopes.length === 0) {
          return yield* new SentryProjectionError({ reason: "not_configured" })
        }

        let foundStore = false
        const merged = new Map<string, typeof Receipt.Type>()
        for (const row of scopes) {
          const scope: M.Scope =
            row.scopeKind === "Machine"
              ? {
                  _tag: "Machine",
                  workspaceId: row.workspaceId,
                  machineId: row.scopeOwner,
                }
              : { _tag: "Workspace", workspaceId: row.workspaceId }
          const record = yield* store
            .get({ scope, plugin: pluginName, key: workspaceKey })
            .pipe(
              Effect.mapError(
                () => new SentryProjectionError({ reason: "unavailable" }),
              ),
            )
          if (record === null || record.value === null) continue
          const text = yield* payloadText(record.value)
          if (text === null) continue
          const parsed = yield* Schema.decodeUnknownEffect(
            Schema.fromJsonString(Workspace),
          )(text).pipe(
            Effect.mapError(
              () => new SentryProjectionError({ reason: "unavailable" }),
            ),
          )
          foundStore = true
          for (const receipt of parsed.receipts) {
            const existing = merged.get(receipt.alert.deliveryId)
            if (
              existing === undefined ||
              (existing.dispatch === "pending" &&
                receipt.dispatch === "scheduled")
            ) {
              merged.set(receipt.alert.deliveryId, receipt)
            }
          }
        }
        if (!foundStore) {
          return yield* new SentryProjectionError({ reason: "not_configured" })
        }

        const ordered = [...merged.values()].sort(
          (a, b) =>
            b.alert.observedAt - a.alert.observedAt ||
            a.alert.deliveryId.localeCompare(b.alert.deliveryId),
        )
        const after = query.after
        const cursor =
          after === undefined
            ? -1
            : ordered.findIndex((receipt) => receipt.alert.deliveryId === after)
        if (after !== undefined && cursor === -1) {
          return yield* new SentryProjectionError({ reason: "invalid_input" })
        }
        const remaining = ordered.slice(cursor + 1)
        const alerts = remaining
          .slice(0, query.limit)
          .map((receipt) => ({ ...receipt.alert, dispatch: receipt.dispatch }))
        return {
          alerts,
          next:
            remaining.length > query.limit
              ? (alerts.at(-1)?.deliveryId ?? null)
              : null,
        }
      })

      return SentryProjection.of({ list })
    }),
  )
}
