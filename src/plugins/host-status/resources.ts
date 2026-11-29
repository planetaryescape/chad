import { Clock, Context, Effect, Layer, Ref, Result, Semaphore } from "effect"
import {
  available,
  collectionDeadlineMs,
  historyLimit,
  historyWindowMs,
  sampleIntervalMs,
  staleAfterMs,
  unavailable,
  type Signal,
  type Snapshot,
  type Status,
  type UnavailableReason,
} from "./model.ts"
import { assess, hostStatus, type DimensionState } from "./health.ts"
import {
  parseCpuTimes,
  parseLoad,
  parseMeminfo,
  parsePressure,
  parseVmstat,
  type CpuTimes,
  type Meminfo,
  type PressureLine,
  type SwapCounters,
} from "./proc.ts"
import {
  HostReader,
  HostReadUnavailable,
  type FilesystemUsage,
  type ProcFile,
} from "./reader.ts"

type Read<A> = Result.Result<A, UnavailableReason>

export interface RawSample {
  readonly at: number
  readonly memory: Read<Meminfo>
  readonly cpu: Read<CpuTimes>
  readonly load: Read<number>
  readonly swap: Read<SwapCounters>
  readonly pressure: {
    readonly cpu: Read<PressureLine>
    readonly memory: Read<PressureLine>
    readonly io: Read<PressureLine>
  }
  readonly disk: Read<FilesystemUsage>
}

export interface Counters {
  readonly at: number
  readonly cpu: CpuTimes | null
  readonly swap: SwapCounters | null
}

const signal = <A>(read: Read<A>, pick: (value: A) => number | null): Signal =>
  Result.match(read, {
    onFailure: unavailable,
    onSuccess: (value) => {
      const result = pick(value)
      return result === null ? unavailable("missing") : available(result)
    },
  })

const ratio = (numerator: number | null, denominator: number | null) =>
  numerator === null ||
  denominator === null ||
  denominator <= 0 ||
  numerator < 0 ||
  numerator > denominator
    ? null
    : numerator / denominator

export const deriveSnapshot = (raw: RawSample, previous: Counters | null) => {
  const elapsed = previous === null ? null : raw.at - previous.at
  const seconds =
    elapsed === null || elapsed <= 0 || elapsed > staleAfterMs
      ? null
      : elapsed / 1000
  const delta = <A>(
    current: Read<A>,
    before: A | null,
    compute: (current: A, before: A, seconds: number) => Signal,
  ): Signal => {
    if (Result.isFailure(current)) return unavailable(current.failure)
    if (before === null) return unavailable("first_sample")
    if (seconds === null) return unavailable("interval_gap")
    return compute(current.success, before, seconds)
  }
  const swapRate = (pick: (value: SwapCounters) => number) =>
    delta(raw.swap, previous?.swap ?? null, (current, before, seconds) => {
      const difference = pick(current) - pick(before)
      return difference < 0
        ? unavailable("counter_reset")
        : available(difference / seconds)
    })
  const snapshot: Snapshot = {
    at: raw.at,
    memory: {
      totalBytes: signal(raw.memory, (m) => m.memTotal),
      availableBytes: signal(raw.memory, (m) => m.memAvailable),
      availableRatio: signal(raw.memory, (m) =>
        ratio(m.memAvailable, m.memTotal),
      ),
    },
    swap: {
      totalBytes: signal(raw.memory, (m) => m.swapTotal),
      usedRatio: Result.match(raw.memory, {
        onFailure: unavailable,
        onSuccess: (m) => {
          if (m.swapTotal === 0) return unavailable("not_applicable")
          const used =
            m.swapTotal === null || m.swapFree === null
              ? null
              : m.swapTotal - m.swapFree
          const value = ratio(used, m.swapTotal)
          return value === null ? unavailable("missing") : available(value)
        },
      }),
      inPagesPerSecond: swapRate((s) => s.pagesIn),
      outPagesPerSecond: swapRate((s) => s.pagesOut),
    },
    cpu: {
      usageRatio: delta(raw.cpu, previous?.cpu ?? null, (current, before) => {
        const total = current.total - before.total
        const idle = current.idle - before.idle
        if (
          current.online !== before.online ||
          total <= 0 ||
          idle < 0 ||
          idle > total
        ) {
          return unavailable("counter_reset")
        }
        return available(1 - idle / total)
      }),
      onlineCpus: signal(raw.cpu, (c) => c.online),
      normalizedLoad: Result.match(raw.load, {
        onFailure: unavailable,
        onSuccess: (load) => signal(raw.cpu, (cpu) => load / cpu.online),
      }),
    },
    pressure: {
      cpuSome: signal(raw.pressure.cpu, (p) => p.some),
      memorySome: signal(raw.pressure.memory, (p) => p.some),
      memoryFull: signal(raw.pressure.memory, (p) => p.full),
      ioSome: signal(raw.pressure.io, (p) => p.some),
      ioFull: signal(raw.pressure.io, (p) => p.full),
    },
    dataVolume: {
      totalBytes: signal(raw.disk, (d) => d.totalBytes),
      availableBytes: signal(raw.disk, (d) => d.availableBytes),
      usedRatio: signal(raw.disk, (d) =>
        ratio(
          d.totalBytes - d.freeBytes,
          d.totalBytes - d.freeBytes + d.availableBytes,
        ),
      ),
    },
  }
  const counters: Counters = {
    at: raw.at,
    cpu: Result.getOrNull(raw.cpu),
    swap: Result.getOrNull(raw.swap),
  }
  return { snapshot, counters }
}

interface State {
  readonly counters: Counters | null
  readonly history: ReadonlyArray<Snapshot>
  readonly dimensions: ReadonlyArray<DimensionState>
}

export class HostResources extends Context.Service<
  HostResources,
  {
    readonly sample: Effect.Effect<void>
    readonly status: Effect.Effect<Status>
    readonly sampling: boolean
  }
>()("chad/plugins/host-status/Resources") {
  static readonly layer = Layer.effect(
    HostResources,
    Effect.gen(function* () {
      const reader = yield* HostReader
      const lock = yield* Semaphore.make(1)
      const state = yield* Ref.make<State>({
        counters: null,
        history: [],
        dimensions: [],
      })
      const read = <A>(
        effect: Effect.Effect<A, HostReadUnavailable>,
      ): Effect.Effect<Read<A>> =>
        effect.pipe(
          Effect.timeoutOrElse({
            duration: collectionDeadlineMs,
            orElse: () =>
              Effect.fail(new HostReadUnavailable({ reason: "deadline" })),
          }),
          Effect.mapError((error) => error.reason),
          Effect.result,
        )
      const proc = <A>(file: ProcFile, parse: (text: string) => A | null) =>
        Effect.map(read(reader.proc(file)), (result): Read<A> =>
          Result.flatMap(result, (text) => {
            const value = parse(text)
            return value === null
              ? Result.fail("invalid")
              : Result.succeed(value)
          }),
        )
      const sample = Effect.gen(function* () {
        const before = yield* Ref.get(state)
        const at = yield* Clock.currentTimeMillis
        if (
          before.counters !== null &&
          at >= before.counters.at &&
          at - before.counters.at < sampleIntervalMs
        )
          return
        const reads = yield* Effect.all(
          {
            memory: proc("meminfo", parseMeminfo),
            cpu: proc("stat", parseCpuTimes),
            load: proc("loadavg", parseLoad),
            swap: proc("vmstat", parseVmstat),
            pressure: Effect.all(
              {
                cpu: proc("pressure/cpu", parsePressure),
                memory: proc("pressure/memory", parsePressure),
                io: proc("pressure/io", parsePressure),
              },
              { concurrency: "unbounded" },
            ),
            disk: read(reader.dataVolume),
          },
          { concurrency: "unbounded" },
        )
        const { snapshot, counters } = deriveSnapshot(
          { at, ...reads },
          before.counters,
        )
        yield* Ref.set(state, {
          counters,
          history: [
            ...before.history.filter(
              (s) => s.at > at - historyWindowMs && s.at < at,
            ),
            snapshot,
          ].slice(-historyLimit),
          dimensions: assess(snapshot, before.dimensions),
        })
      }).pipe(Effect.withSpan("HostResources.sample"))
      const status = Effect.gen(function* () {
        const current = yield* Ref.get(state)
        return hostStatus(
          current.history,
          current.dimensions,
          yield* Clock.currentTimeMillis,
        )
      })
      return HostResources.of({
        sample: Semaphore.withPermit(lock, sample),
        status,
        sampling: reader.sampling,
      })
    }),
  )
}
