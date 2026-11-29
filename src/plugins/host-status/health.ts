import {
  type Dimension,
  type Phase,
  type Signal,
  type Snapshot,
  type Status,
  signalValue,
  staleAfterMs,
} from "./model.ts"

interface Condition {
  readonly signal: Signal
  readonly direction: "above" | "below"
  readonly enter: number
  readonly exit: number
}

export interface DimensionState {
  readonly id: Dimension
  readonly phase: Phase
  readonly high: number
  readonly low: number
  readonly at: number
}

const level = (conditions: readonly [Condition, ...Array<Condition>]) => {
  const values = conditions.map((condition) => ({
    ...condition,
    value: signalValue(condition.signal),
  }))
  if (
    values.some(
      ({ value, direction, enter }) =>
        value !== null &&
        (direction === "above" ? value >= enter : value <= enter),
    )
  )
    return "high"
  if (values[0]?.value === null) return "unknown"
  if (
    values.every(
      ({ value, direction, exit }) =>
        value === null ||
        (direction === "above" ? value <= exit : value >= exit),
    )
  )
    return "low"
  return "between"
}

const conditions = (
  s: Snapshot,
): ReadonlyArray<{
  readonly id: Dimension
  readonly conditions: readonly [Condition, ...Array<Condition>]
}> => [
  {
    id: "memory",
    conditions: [
      {
        signal: s.memory.availableRatio,
        direction: "below",
        enter: 0.1,
        exit: 0.2,
      },
      { signal: s.pressure.memoryFull, direction: "above", enter: 10, exit: 2 },
      {
        signal: s.pressure.memorySome,
        direction: "above",
        enter: 40,
        exit: 10,
      },
    ],
  },
  {
    id: "swap",
    conditions: [
      {
        signal: s.swap.outPagesPerSecond,
        direction: "above",
        enter: 256,
        exit: 16,
      },
      {
        signal: s.swap.inPagesPerSecond,
        direction: "above",
        enter: 256,
        exit: 16,
      },
    ],
  },
  {
    id: "cpu",
    conditions: [
      { signal: s.cpu.usageRatio, direction: "above", enter: 0.9, exit: 0.7 },
      { signal: s.pressure.cpuSome, direction: "above", enter: 50, exit: 20 },
      { signal: s.cpu.normalizedLoad, direction: "above", enter: 1.5, exit: 1 },
    ],
  },
  {
    id: "io",
    conditions: [
      { signal: s.pressure.ioSome, direction: "above", enter: 50, exit: 20 },
      { signal: s.pressure.ioFull, direction: "above", enter: 20, exit: 5 },
    ],
  },
  {
    id: "dataVolume",
    conditions: [
      {
        signal: s.dataVolume.usedRatio,
        direction: "above",
        enter: 0.92,
        exit: 0.88,
      },
    ],
  },
]

export const assess = (
  snapshot: Snapshot,
  previous: ReadonlyArray<DimensionState>,
): ReadonlyArray<DimensionState> =>
  conditions(snapshot).map(({ id, conditions }) => {
    const before = previous.find((state) => state.id === id)
    const contiguous =
      before !== undefined &&
      snapshot.at > before.at &&
      snapshot.at - before.at <= staleAfterMs
    const sample = level(conditions)
    const high = sample === "high" ? (contiguous ? before.high : 0) + 1 : 0
    const low = sample === "low" ? (contiguous ? before.low : 0) + 1 : 0
    let phase: Phase = contiguous ? before.phase : "unknown"
    if (sample === "unknown") phase = "unknown"
    if (high >= 4) phase = "pressure"
    if (low >= 6) phase = "clear"
    return {
      id,
      phase,
      high: Math.min(high, 4),
      low: Math.min(low, 6),
      at: snapshot.at,
    }
  })

export const hostStatus = (
  history: ReadonlyArray<Snapshot>,
  states: ReadonlyArray<DimensionState>,
  now: number,
): Status => {
  const latest = history.at(-1) ?? null
  let freshness: Status["freshness"] = "unavailable"
  if (latest !== null) {
    const hostSignals = [
      latest.memory.totalBytes,
      latest.cpu.onlineCpus,
      latest.cpu.normalizedLoad,
      latest.swap.totalBytes,
      latest.pressure.cpuSome,
      latest.pressure.memorySome,
      latest.pressure.ioSome,
    ]
    if (hostSignals.some((signal) => signal._tag === "Available"))
      freshness = "fresh"
    if (now < latest.at || now - latest.at > staleAfterMs) freshness = "stale"
  }
  let overall: Status["overall"] = "unknown"
  if (freshness === "stale") {
    overall = "stale"
  } else if (states.some((state) => state.phase === "pressure")) {
    overall = "pressure"
  } else if (
    states.length > 0 &&
    states.every((state) => state.phase === "clear")
  ) {
    overall = "clear"
  } else if (states.some((state) => state.phase === "clear")) {
    overall = "partial"
  }
  return {
    scope: "mounted_host_metrics_and_data_volume",
    now,
    freshness,
    overall,
    latest,
    dimensions: states.map(({ id, phase }) => ({
      id,
      phase: freshness === "stale" ? "unknown" : phase,
    })),
    historySamples: history.length,
    historySpanMs:
      latest === null ? 0 : latest.at - (history[0]?.at ?? latest.at),
  }
}
