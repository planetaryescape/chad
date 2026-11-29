import { Schema } from "effect"

export const HostSignal = Schema.TaggedUnion({
  Available: { value: Schema.Finite },
  Unavailable: {
    reason: Schema.Literals([
      "first_sample",
      "counter_reset",
      "interval_gap",
      "missing",
      "invalid",
      "deadline",
      "not_applicable",
    ]),
  },
})
export type HostSignal = typeof HostSignal.Type

export const HostSnapshot = Schema.Struct({
  at: Schema.Finite,
  memory: Schema.Struct({
    totalBytes: HostSignal,
    availableBytes: HostSignal,
    availableRatio: HostSignal,
  }),
  swap: Schema.Struct({
    totalBytes: HostSignal,
    usedRatio: HostSignal,
    inPagesPerSecond: HostSignal,
    outPagesPerSecond: HostSignal,
  }),
  cpu: Schema.Struct({
    usageRatio: HostSignal,
    onlineCpus: HostSignal,
    normalizedLoad: HostSignal,
  }),
  pressure: Schema.Struct({
    cpuSome: HostSignal,
    memorySome: HostSignal,
    memoryFull: HostSignal,
    ioSome: HostSignal,
    ioFull: HostSignal,
  }),
  dataVolume: Schema.Struct({
    totalBytes: HostSignal,
    availableBytes: HostSignal,
    usedRatio: HostSignal,
  }),
})
export type HostSnapshot = typeof HostSnapshot.Type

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
  latest: Schema.NullOr(HostSnapshot),
  dimensions: Schema.Array(
    Schema.Struct({
      id: Schema.Literals(["memory", "swap", "cpu", "io", "dataVolume"]),
      phase: Schema.Literals(["unknown", "clear", "pressure"]),
    }),
  ),
  historySamples: Schema.Int,
  historySpanMs: Schema.Finite,
})
export type HostStatus = typeof HostStatus.Type
