import { Schema } from "effect"

export const sampleIntervalMs = 30_000
export const collectionDeadlineMs = 2_000
export const staleAfterMs = 90_000
export const historyWindowMs = 30 * 60_000
export const historyLimit = 61
export const maxReadBytes = 64 * 1024

export const UnavailableReason = Schema.Literals([
  "first_sample",
  "counter_reset",
  "interval_gap",
  "missing",
  "invalid",
  "deadline",
  "not_applicable",
])
export type UnavailableReason = typeof UnavailableReason.Type

export const Signal = Schema.TaggedUnion({
  Available: { value: Schema.Finite },
  Unavailable: { reason: UnavailableReason },
})
export type Signal = typeof Signal.Type

export const unavailable = (reason: UnavailableReason): Signal =>
  Signal.cases.Unavailable.make({ reason })

export const available = (value: number): Signal =>
  Number.isFinite(value)
    ? Signal.cases.Available.make({ value })
    : unavailable("invalid")

export const signalValue = (signal: Signal) =>
  Signal.match(signal, {
    Available: ({ value }) => value,
    Unavailable: () => null,
  })

export const Snapshot = Schema.Struct({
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
export type Snapshot = typeof Snapshot.Type

export const Phase = Schema.Literals(["unknown", "clear", "pressure"])
export type Phase = typeof Phase.Type
export const Dimension = Schema.Literals([
  "memory",
  "swap",
  "cpu",
  "io",
  "dataVolume",
])
export type Dimension = typeof Dimension.Type

export const Status = Schema.Struct({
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
export type Status = typeof Status.Type
