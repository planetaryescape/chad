import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as NodePath from "@effect/platform-node/NodePath"
import { it } from "@effect/vitest"
import { ConfigProvider, Effect, Fiber, Layer, Result, Schema } from "effect"
import { TestClock } from "effect/testing"
import { expect, test } from "vitest"
import {
  assess,
  hostStatus,
  type DimensionState,
} from "../../src/plugins/host-status/health.ts"
import {
  collectionDeadlineMs,
  sampleIntervalMs,
  staleAfterMs,
  type Snapshot,
} from "../../src/plugins/host-status/model.ts"
import {
  parseCpuTimes,
  parseLoad,
  parseMeminfo,
  parsePressure,
  parseVmstat,
} from "../../src/plugins/host-status/proc.ts"
import {
  HostReader,
  HostReadUnavailable,
  ProcRoot,
} from "../../src/plugins/host-status/reader.ts"
import {
  deriveSnapshot,
  HostResources,
  type Counters,
  type RawSample,
} from "../../src/plugins/host-status/resources.ts"

const raw = (at: number, pressure = false): RawSample => ({
  at,
  memory: Result.succeed(
    parseMeminfo(
      `MemTotal: 1000 kB\nMemAvailable: ${pressure ? 50 : 500} kB\nSwapTotal: 200 kB\nSwapFree: 100 kB\n`,
    ),
  ),
  cpu: Result.succeed({ total: 1000 + at, idle: 500 + at / 2, online: 2 }),
  load: Result.succeed(1),
  swap: Result.succeed({ pagesIn: 10, pagesOut: 20 }),
  pressure: {
    cpu: Result.succeed(
      parsePressure("some avg10=0.50 avg60=0.00 avg300=0.00 total=10\n"),
    ),
    memory: Result.succeed({ some: 0, full: 0 }),
    io: Result.succeed({ some: 0, full: 0 }),
  },
  disk: Result.succeed({
    totalBytes: 1000,
    freeBytes: 500,
    availableBytes: 400,
  }),
})

test("Linux metric parsing and counter sampling preserve missing evidence, omit guest double-counting, and reject resets and gaps", () => {
  expect(
    parseCpuTimes("cpu 10 0 20 40 5 0 0 0 10 0\ncpu0 1\ncpu1 1\n"),
  ).toEqual({
    total: 75,
    idle: 45,
    online: 2,
  })
  expect(parseCpuTimes("cpu 10 nope 20 40 5\ncpu0 1\n")).toBeNull()
  expect(parseLoad("3.00 2.00 1.00 1/100 1\n")).toBe(3)
  expect(parseLoad("broken\n")).toBeNull()
  expect(parseVmstat("pswpin 2\npswpout 5\n")).toEqual({
    pagesIn: 2,
    pagesOut: 5,
  })
  expect(parseVmstat("pswpin 2\n")).toBeNull()
  expect(parseMeminfo("MemTotal: 100 kB\n")).toEqual({
    memTotal: 102400,
    memAvailable: null,
    swapTotal: null,
    swapFree: null,
  })
  expect(parsePressure("some avg10=101.0 avg60=0\n")).toEqual({
    some: null,
    full: null,
  })
  const first = deriveSnapshot(raw(0), null)
  expect(first.snapshot.cpu.usageRatio).toMatchObject({
    _tag: "Unavailable",
    reason: "first_sample",
  })
  const next = deriveSnapshot(raw(sampleIntervalMs), first.counters)
  expect(next.snapshot.cpu.usageRatio).toEqual({
    _tag: "Available",
    value: 0.5,
  })
  expect(next.snapshot.swap.outPagesPerSecond).toEqual({
    _tag: "Available",
    value: 0,
  })
  expect(next.snapshot.dataVolume.usedRatio).toMatchObject({
    _tag: "Available",
    value: 500 / 900,
  })
  expect(
    deriveSnapshot(raw(1), next.counters).snapshot.cpu.usageRatio,
  ).toMatchObject({
    _tag: "Unavailable",
    reason: "interval_gap",
  })
  expect(
    deriveSnapshot(raw(staleAfterMs + 1), first.counters).snapshot.cpu
      .usageRatio,
  ).toMatchObject({
    _tag: "Unavailable",
    reason: "interval_gap",
  })
  expect(
    deriveSnapshot(
      {
        ...raw(sampleIntervalMs),
        cpu: Result.succeed({ total: 1, idle: 0, online: 2 }),
      },
      first.counters,
    ).snapshot.cpu.usageRatio,
  ).toMatchObject({
    _tag: "Unavailable",
    reason: "counter_reset",
  })
})

test("pressure requires four high samples, recovery six low samples, and missing or stale samples never claim a healthy host", () => {
  let dimensions: ReadonlyArray<DimensionState> = []
  let counters: Counters | null = null
  const history: Array<Snapshot> = []
  for (let i = 0; i < 10; i++) {
    const next = deriveSnapshot(raw(i * sampleIntervalMs, i < 4), counters)
    counters = next.counters
    history.push(next.snapshot)
    dimensions = assess(next.snapshot, dimensions)
    const memory = dimensions.find((d) => d.id === "memory")
    if (i === 2) expect(memory?.phase).toBe("unknown")
    if (i === 3 || i === 8) expect(memory?.phase).toBe("pressure")
    if (i === 9) expect(memory?.phase).toBe("clear")
  }
  const latest = history.at(-1)
  expect(latest).toBeDefined()
  const stale = hostStatus(
    history,
    dimensions,
    10 * sampleIntervalMs + staleAfterMs,
  )
  expect(stale).toMatchObject({ freshness: "stale", overall: "stale" })
  expect(stale.dimensions.every((d) => d.phase === "unknown")).toBe(true)
  const missing: RawSample = {
    at: 10 * sampleIntervalMs,
    memory: Result.fail("missing"),
    cpu: Result.fail("missing"),
    load: Result.fail("missing"),
    swap: Result.fail("missing"),
    pressure: {
      cpu: Result.fail("missing"),
      memory: Result.fail("missing"),
      io: Result.fail("missing"),
    },
    disk: Result.fail("missing"),
  }
  const snapshot = deriveSnapshot(missing, counters).snapshot
  const status = hostStatus(
    [snapshot],
    assess(snapshot, dimensions),
    snapshot.at,
  )
  expect(status).toMatchObject({ freshness: "unavailable", overall: "unknown" })
  expect(status.dimensions.every((d) => d.phase === "unknown")).toBe(true)
  expect(snapshot.memory.availableBytes).toMatchObject({
    _tag: "Unavailable",
    reason: "missing",
  })
  expect(hostStatus([], [], 0)).toMatchObject({
    freshness: "unavailable",
    latest: null,
  })
})

it.effect(
  "sampling deadlines keep completed evidence, serialize concurrent requests, and expose stale cached samples",
  () =>
    Effect.gen(function* () {
      const resources = yield* HostResources
      const sampling = yield* Effect.all([resources.sample, resources.sample], {
        concurrency: "unbounded",
      }).pipe(Effect.forkScoped)
      yield* TestClock.adjust(collectionDeadlineMs)
      yield* Fiber.join(sampling)
      const status = yield* resources.status
      expect(status).toMatchObject({
        freshness: "fresh",
        historySamples: 1,
        latest: {
          memory: { totalBytes: { _tag: "Available", value: 1024000 } },
          cpu: { onlineCpus: { _tag: "Unavailable", reason: "deadline" } },
        },
      })
      yield* TestClock.adjust(staleAfterMs)
      expect(yield* resources.status).toMatchObject({
        freshness: "stale",
        overall: "stale",
      })
    }).pipe(
      Effect.provide(HostResources.layer),
      Effect.provideService(
        HostReader,
        HostReader.of({
          proc: (file) => {
            if (file === "stat") return Effect.never
            if (file === "meminfo")
              return Effect.succeed("MemTotal: 1000 kB\nMemAvailable: 500 kB\n")
            return Effect.fail(new HostReadUnavailable({ reason: "missing" }))
          },
          dataVolume: Effect.fail(
            new HostReadUnavailable({ reason: "missing" }),
          ),
          sampling: false,
        }),
      ),
    ),
)

test("the real file adapter reads only bounded metric files and rejects symlinks, oversized input, and the container proc root", async () => {
  const directory = mkdtempSync(join(tmpdir(), "chad-host-metrics-"))
  try {
    mkdirSync(join(directory, "pressure"))
    writeFileSync(join(directory, "meminfo"), "MemTotal: 100 kB\n")
    writeFileSync(join(directory, "stat"), "x".repeat(65537))
    writeFileSync(join(directory, "private"), "not metric data")
    symlinkSync(join(directory, "private"), join(directory, "loadavg"))
    const readerLayer = HostReader.layer.pipe(
      Layer.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            procRoot: directory,
            dataPath: directory,
            sampling: false,
          }),
        ),
      ),
    )
    const read = await Effect.runPromise(
      Effect.gen(function* () {
        const reader = yield* HostReader
        return {
          meminfo: yield* reader.proc("meminfo"),
          oversized: yield* reader.proc("stat").pipe(Effect.result),
          symlink: yield* reader.proc("loadavg").pipe(Effect.result),
          missing: yield* reader.proc("vmstat").pipe(Effect.result),
          disk: yield* reader.dataVolume,
        }
      }).pipe(Effect.provide(readerLayer)),
    )
    expect(read.meminfo).toBe("MemTotal: 100 kB\n")
    expect(read.oversized).toMatchObject({
      _tag: "Failure",
      failure: { reason: "invalid" },
    })
    expect(read.symlink._tag).toBe("Failure")
    expect(read.missing).toMatchObject({
      _tag: "Failure",
      failure: { reason: "missing" },
    })
    expect(read.disk.totalBytes).toBeGreaterThan(0)
    expect(Schema.is(ProcRoot)("/proc")).toBe(false)
    expect(Schema.is(ProcRoot)("/proc/")).toBe(false)
    expect(Schema.is(ProcRoot)("/host/proc/../private")).toBe(false)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
