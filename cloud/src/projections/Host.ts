import { and, eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Context, DateTime, Effect, Layer, Schema } from "effect"
import * as M from "../persistence/Model.ts"
import { PluginStore } from "../persistence/PluginStore.ts"
import { pluginRecords } from "../persistence/schema.ts"
import { D1Binding } from "../storage/D1.ts"

const pluginName = "host-status"
const statusKey = "host-status/latest/v1"
const staleAfterMs = 90_000

const UnavailableReason = Schema.Literals([
  "first_sample",
  "counter_reset",
  "interval_gap",
  "missing",
  "invalid",
  "deadline",
  "not_applicable",
])
const Signal = Schema.TaggedUnion({
  Available: { value: Schema.Finite },
  Unavailable: { reason: UnavailableReason },
})
const Snapshot = Schema.Struct({
  at: Schema.Finite,
  memory: Schema.Struct({
    totalBytes: Signal,
    availableBytes: Signal,
    availableRatio: Signal,
  }),
  swap: Schema.Struct({
    totalBytes: Signal,
    usedRatio: Signal,
    inPagesPerSecond: Signal,
    outPagesPerSecond: Signal,
  }),
  cpu: Schema.Struct({
    usageRatio: Signal,
    onlineCpus: Signal,
    normalizedLoad: Signal,
  }),
  pressure: Schema.Struct({
    cpuSome: Signal,
    memorySome: Signal,
    memoryFull: Signal,
    ioSome: Signal,
    ioFull: Signal,
  }),
  dataVolume: Schema.Struct({
    totalBytes: Signal,
    availableBytes: Signal,
    usedRatio: Signal,
  }),
})
const Dimension = Schema.Literals(["memory", "swap", "cpu", "io", "dataVolume"])
const Phase = Schema.Literals(["unknown", "clear", "pressure"])

export const HostStatus = Schema.Struct({
  scope: Schema.Literal("mounted_host_metrics_and_data_volume"),
  now: Schema.Finite,
  freshness: Schema.Literals(["fresh", "stale", "unavailable"]),
  overall: Schema.Literals([
    "pressure",
    "clear",
    "partial",
    "unknown",
    "stale",
  ]),
  latest: Schema.NullOr(Snapshot),
  dimensions: Schema.Array(Schema.Struct({ id: Dimension, phase: Phase })),
  historySamples: Schema.Int,
  historySpanMs: Schema.Finite,
})
export type HostStatus = typeof HostStatus.Type

export class HostProjectionError extends Schema.TaggedError<HostProjectionError>()(
  "HostProjectionError",
  { reason: Schema.Literals(["not_configured", "unavailable"]) },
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

const evaluateFreshness = (status: HostStatus, now: number): HostStatus => {
  if (status.latest === null) return { ...status, now }
  const isStale =
    now < status.latest.at || now - status.latest.at > staleAfterMs
  if (!isStale) return { ...status, now }
  return {
    ...status,
    now,
    freshness: "stale",
    overall: "stale",
    dimensions: status.dimensions.map((dimension) => ({
      id: dimension.id,
      phase: "unknown",
    })),
  }
}

export class HostProjection extends Context.Service<
  HostProjection,
  {
    readonly latest: Effect.Effect<HostStatus, HostProjectionError>
  }
>()("chad/cloud/projections/HostProjection") {
  static readonly layer = Layer.effect(
    HostProjection,
    Effect.gen(function* () {
      const db = drizzle(yield* D1Binding)
      const store = yield* PluginStore

      const latest = Effect.gen(function* () {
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
                  eq(pluginRecords.key, statusKey),
                ),
              )
              .limit(32),
          catch: () => new HostProjectionError({ reason: "unavailable" }),
        })
        const scopes = yield* Schema.decodeUnknownEffect(
          Schema.Array(ScopeRow),
        )(rows).pipe(
          Effect.mapError(
            () => new HostProjectionError({ reason: "unavailable" }),
          ),
        )
        if (scopes.length === 0) {
          return yield* new HostProjectionError({ reason: "not_configured" })
        }

        let best: HostStatus | null = null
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
            .get({ scope, plugin: pluginName, key: statusKey })
            .pipe(
              Effect.mapError(
                () => new HostProjectionError({ reason: "unavailable" }),
              ),
            )
          if (record === null || record.value === null) continue
          const text = yield* payloadText(record.value)
          if (text === null) continue
          const parsed = yield* Schema.decodeUnknownEffect(
            Schema.fromJsonString(HostStatus),
          )(text).pipe(
            Effect.mapError(
              () => new HostProjectionError({ reason: "unavailable" }),
            ),
          )
          const parsedAt = parsed.latest?.at ?? parsed.now
          const bestAt =
            best === null ? -Infinity : (best.latest?.at ?? best.now)
          if (best === null || parsedAt >= bestAt) {
            best = parsed
          }
        }
        if (best === null) {
          return yield* new HostProjectionError({ reason: "not_configured" })
        }
        const now = DateTime.toEpochMillis(yield* DateTime.now)
        return evaluateFreshness(best, now)
      }).pipe(Effect.withSpan("HostProjection.latest"))

      return HostProjection.of({ latest })
    }),
  )
}
