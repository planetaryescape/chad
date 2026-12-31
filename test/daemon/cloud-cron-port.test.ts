import { createServer } from "node:http"
import * as NodeServices from "@effect/platform-node/NodeServices"
import {
  Context,
  DateTime,
  Effect,
  Exit,
  Layer,
  Redacted,
  Schema,
  Stream,
} from "effect"
import { type Tool, Toolkit } from "effect/ai"
import { ChatTest, ChatThread } from "effect/chat"
import { FetchHttpClient } from "effect/http"
import { KeyValueStore } from "effect/persistence"
import { expect, onTestFinished, test } from "vitest"
import * as Contributions from "../../src/daemon/Contributions.ts"
import { Activity } from "../../src/Activity.ts"
import * as CronKV from "../../src/executor/CronKV.ts"
import type { Binding } from "../../src/executor/ActiveExecution.ts"
import type { Config } from "../../src/executor/Config.ts"
import { CloudError, ExecutionRef } from "../../src/executor/Protocol.ts"
import * as Plugin from "../../src/Plugin.ts"
import cron from "../../src/plugins/cron/index.ts"
import * as Jobs from "../../src/plugins/cron/Jobs.ts"
import { CurrentSession, type Turn } from "../../src/Session.ts"
import { Turns } from "../../src/Turns.ts"

const Record = Schema.Struct({
  version: Schema.Literal(1),
  workspaceId: Schema.String,
  name: Schema.String,
  revision: Schema.Int,
  targetMachineId: Schema.String,
  timezone: Schema.String,
  job: Schema.NullOr(Jobs.Job),
})
const Input = Schema.Struct({
  workspaceId: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  expectedRevision: Schema.optionalKey(Schema.Int),
  targetMachineId: Schema.optionalKey(Schema.String),
  timezone: Schema.optionalKey(Schema.String),
  job: Schema.optionalKey(Jobs.Job),
  jobId: Schema.optionalKey(Schema.String),
  key: Schema.optionalKey(Schema.String),
  value: Schema.optionalKey(Schema.Json),
  scope: Schema.optionalKey(
    Schema.TaggedStruct("Machine", {
      workspaceId: Schema.String,
      machineId: Schema.String,
    }),
  ),
  plugin: Schema.optionalKey(Schema.String),
  provenance: Schema.optionalKey(Schema.Json),
})
const background = {
  workspaceId: "workspace",
  connectionId: "connection",
  actorId: "owner",
}
const unavailable = new CloudError({
  operation: "binding",
  reason: "CapabilityUnavailable",
})
const job: Jobs.Job = {
  name: "daily",
  id: "job",
  thread: "discord:channel",
  prompt: Jobs.wrap("daily", "Read the news."),
  cron: "0 9 * * *",
  enabled: true,
  notify: false,
  failures: 0,
}
const session = CurrentSession.of({
  session: {
    id: "session",
    thread: ChatThread.make("discord", "channel"),
    kind: "direct",
    directory: "/tmp/opencode",
  },
  turn: Effect.succeedNone,
})
const binding: Binding = {
  execution: {
    sessionId: "session",
    requestKey: "request",
    turnId: "turn",
    attemptId: "attempt",
    machine: { machineId: "a", incarnationId: "incarnation" },
  },
  authority: {
    beforeAction: Effect.void,
    checkpoint: () => Effect.void,
    controls: Effect.succeed({ controls: [], next: null }),
    acknowledge: () => Effect.void,
  },
}

const fixture = async (scope = background) => {
  const workspaceId = scope.workspaceId
  const records = new Map<string, typeof Record.Type>()
  const privateRecords = new Map<string, Schema.Json>()
  const faults = { privateConflict: false, raceCreate: false }
  const requests: Array<{
    path: string
    machine: string
    body: typeof Input.Type
  }> = []
  const headers: Array<{ name: string; value: string; decoded: unknown }> = []
  const failures: Array<unknown> = []
  const server = createServer(async (request, response) => {
    const respond = (body: unknown, status = 200) => {
      response.writeHead(status, { "content-type": "application/json" })
      response.end(JSON.stringify(body))
    }
    try {
      expect(request.headers.authorization).toBe("Bearer fixture-token")
      expect(request.headers["x-chad-protocol-version"]).toBe("1")
      const machine = Schema.decodeUnknownSync(Schema.String)(
        request.headers["x-chad-machine-id"],
      )
      const chunks: Array<Buffer> = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const body = Schema.decodeSync(Schema.fromJsonString(Input))(
        Buffer.concat(chunks).toString(),
      )
      const path = request.url ?? ""
      requests.push({ path, machine, body })
      if (path.startsWith("/api/persistence/plugins/")) {
        expect(body.scope).toEqual({
          _tag: "Machine",
          workspaceId,
          machineId: machine,
        })
        expect(body.plugin).toBe("cron")
        const key = machine + "/" + body.key
        if (path.endsWith("/get"))
          return respond(privateRecords.get(key) ?? null)
        if (faults.privateConflict) return respond(null, 409)
        const record = {
          key: body.key,
          revision: 1,
          value: body.value,
          provenance: body.provenance,
        }
        privateRecords.set(key, Schema.decodeUnknownSync(Schema.Json)(record))
        return respond(record)
      }
      expect(body.workspaceId).toBe(workspaceId)
      const interactive = request.headers["x-chad-execution"] !== undefined
      if (!interactive) {
        const name = "x-chad-timer-scope"
        const value = Schema.decodeUnknownSync(Schema.String)(
          request.headers[name],
        )
        const decoded = Schema.decodeSync(
          Schema.fromJsonString(
            Schema.Struct({
              workspaceId: Schema.String,
              connectionId: Schema.String,
              actorId: Schema.String,
              plugin: Schema.Literal("cron"),
            }),
          ),
        )(value)
        expect(decoded).toEqual({ ...scope, plugin: "cron" })
        headers.push({ name, value, decoded })
      } else {
        const name = "x-chad-execution"
        const value = Schema.decodeUnknownSync(Schema.String)(
          request.headers[name],
        )
        const decoded = Schema.decodeSync(Schema.fromJsonString(ExecutionRef))(
          value,
        )
        headers.push({ name, value, decoded })
      }
      if (path.endsWith("/list"))
        return respond({
          items: [...records.values()].filter(
            (record) => interactive || record.targetMachineId === machine,
          ),
          next: null,
        })
      const name = body.name ?? ""
      if (
        faults.raceCreate &&
        name === "race" &&
        path.endsWith("/save") &&
        body.job !== undefined
      )
        records.set(name, {
          version: 1,
          workspaceId,
          name,
          revision: 1,
          targetMachineId: "a",
          timezone: "UTC",
          job: { ...body.job, id: "winning-job" },
        })
      const previous = records.get(name)
      if (path.endsWith("/get")) return respond(previous ?? null)
      if (path.endsWith("/assigned"))
        return respond(
          previous !== undefined &&
            previous.targetMachineId === machine &&
            previous.job?.id === body.jobId,
        )
      const existingLive = previous !== undefined && previous.job !== null
      if (!existingLive && !interactive) return respond(null, 403)
      if (
        (previous?.revision ?? 0) !== body.expectedRevision ||
        (existingLive && previous.targetMachineId !== machine) ||
        (!existingLive && body.targetMachineId !== machine)
      )
        return respond(null, 409)
      const next = Record.make({
        version: 1,
        workspaceId,
        name,
        revision: (previous?.revision ?? 0) + 1,
        targetMachineId: existingLive ? previous.targetMachineId : machine,
        timezone: body.timezone ?? (existingLive ? previous.timezone : "UTC"),
        job: path.endsWith("/remove") ? null : (body.job ?? null),
      })
      records.set(name, next)
      respond(next)
    } catch (error) {
      failures.push(error)
      respond(null, 500)
    }
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  )
  onTestFinished(() => {
    if (failures.length > 0) throw failures[0]
  })
  const address = server.address()
  if (address === null || typeof address === "string")
    throw new Error("fixture did not listen")
  const config = (machineId: string): Config => ({
    url: `http://127.0.0.1:${address.port}`,
    machineId,
    token: Redacted.make("fixture-token"),
  })
  const layer = (
    machine: string,
    current: Effect.Effect<Binding, CloudError> = Effect.fail(unavailable),
  ) =>
    CronKV.layer(config(machine), workspaceId, "cron", current, scope).pipe(
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(DateTime.layerCurrentZoneNamed("Europe/London")),
    )
  return { records, privateRecords, requests, layer, faults, headers }
}

test("cron JSON headers round trip Unicode scope and execution IDs as ASCII over real HTTP", async () => {
  const scope = {
    workspaceId: "workspace/東京🌍",
    connectionId: "connection/连接🔗",
    actorId: "owner/所有者",
  }
  const cloud = await fixture(scope)
  const execution: ExecutionRef = {
    sessionId: "session/会話🌍",
    requestKey: "request/要求",
    turnId: "turn/順番",
    attemptId: "attempt/試行",
    machine: { machineId: "a", incarnationId: "incarnation/化身" },
  }
  await Effect.runPromise(
    Effect.gen(function* () {
      const background = yield* Layer.build(cloud.layer("a"))
      expect(yield* Context.get(background, Jobs.Persistence).all).toEqual([])
      const active = yield* Layer.build(
        cloud.layer("a", Effect.succeed({ ...binding, execution })),
      )
      expect(yield* Context.get(active, Jobs.Persistence).all).toEqual([])
    }).pipe(Effect.scoped),
  )
  expect(cloud.headers).toHaveLength(2)
  expect(cloud.headers.map((header) => header.decoded)).toEqual([
    { ...scope, plugin: "cron" },
    execution,
  ])
  for (const header of cloud.headers) {
    expect(header.value).not.toMatch(/[\u0080-\uffff]/)
    expect(header.value).toContain("\\u")
  }
})

test("recreating a deleted foreign name uses the new machine and owner timezone while preserving tombstone CAS", async () => {
  const cloud = await fixture()
  const tombstone = Record.make({
    version: 1,
    workspaceId: "workspace",
    name: "deleted",
    revision: 7,
    targetMachineId: "a",
    timezone: "America/New_York",
    job: null,
  })
  cloud.records.set(tombstone.name, tombstone)
  cloud.records.set(job.name, { ...tombstone, name: job.name, job })
  await Effect.runPromise(
    Effect.gen(function* () {
      const context = yield* Layer.build(
        cloud.layer(
          "b",
          Effect.succeed({
            ...binding,
            execution: {
              ...binding.execution,
              machine: { ...binding.execution.machine, machineId: "b" },
            },
          }),
        ),
      )
      const port = Context.get(context, Jobs.Persistence)
      const foreign = yield* port.get(job.name)
      if (foreign === undefined) return yield* Effect.die("missing foreign job")
      expect(
        Exit.isFailure(
          yield* Effect.exit(port.set({ ...foreign, failures: 1 })),
        ),
      ).toBe(true)
      expect(cloud.records.get(job.name)?.targetMachineId).toBe("a")
      expect(yield* port.get(tombstone.name)).toBeUndefined()
      const recreated = {
        ...job,
        name: tombstone.name,
        id: "recreated-job",
        prompt: Jobs.wrap(tombstone.name, "New definition."),
      }
      yield* port.set(recreated)
      expect(cloud.records.get(tombstone.name)).toEqual({
        ...tombstone,
        revision: 8,
        targetMachineId: "b",
        timezone: "Europe/London",
        job: recreated,
      })
      expect(
        cloud.requests.find((request) => request.path.endsWith("/save"))?.body
          .expectedRevision,
      ).toBe(7)
    }).pipe(Effect.scoped),
  )
})

test("shared cron CAS preserves assignment, stale writes fail without refreshing, and private timer mappings stay machine scoped", async () => {
  const cloud = await fixture()
  await Effect.runPromise(
    Effect.gen(function* () {
      const a = yield* Layer.build(cloud.layer("a", Effect.succeed(binding)))
      const b = yield* Layer.build(cloud.layer("b"))
      const pa = Context.get(a, Jobs.Persistence)
      const pb = Context.get(b, Jobs.Persistence)
      expect(yield* pa.get(job.name)).toBeUndefined()
      expect(yield* pb.get(job.name)).toBeUndefined()
      yield* pa.set(job)
      expect(Exit.isFailure(yield* Effect.exit(pb.set(job)))).toBe(true)
      expect(cloud.records.get(job.name)?.targetMachineId).toBe("a")
      expect(yield* pb.all).toEqual([])
      const global = yield* pb.all.pipe(
        Effect.provideService(CurrentSession, session),
        Effect.exit,
      )
      expect(Exit.isFailure(global)).toBe(true)
      const foreign = yield* pb.get(job.name)
      expect(foreign?.timezone).toBe("Europe/London")
      expect(foreign !== undefined && pb.target(foreign)).toBe("a")
      expect(foreign !== undefined && (yield* pb.assigned(foreign))).toBe(false)
      expect(Exit.isFailure(yield* Effect.exit(pb.remove(job.name)))).toBe(true)
      const old = yield* pa.get(job.name)
      if (old === undefined) return yield* Effect.die("missing job")
      const before = cloud.records.get(job.name)
      if (before === undefined) return yield* Effect.die("missing record")
      cloud.records.set(job.name, { ...before, revision: before.revision + 1 })
      const reads = cloud.requests.filter((r) => r.path.endsWith("/get")).length
      expect(
        Exit.isFailure(yield* Effect.exit(pa.set({ ...old, failures: 1 }))),
      ).toBe(true)
      expect(cloud.requests.filter((r) => r.path.endsWith("/get")).length).toBe(
        reads,
      )
      expect(cloud.records.get(job.name)?.job?.failures).toBe(0)
      const kv = Context.get(a, KeyValueStore.KeyValueStore)
      yield* kv.set("native-timer-thread/daily", "discord:channel")
      expect(yield* kv.get("native-timer-thread/daily")).toBe("discord:channel")
      cloud.faults.privateConflict = true
      let callbacks = 0
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            kv.modify("native-timer-thread/daily", (value) => {
              callbacks++
              return value + "-changed"
            }),
          ),
        ),
      ).toBe(true)
      expect(callbacks).toBe(1)
      expect(yield* kv.get("native-timer-thread/daily")).toBe("discord:channel")
      expect(cloud.privateRecords.size).toBe(1)
      expect(cloud.privateRecords.has("a/daily")).toBe(false)
    }).pipe(Effect.scoped),
  )
})

test("interactive reads are global, paused assignment is legal, and missing or rejected execution never falls back to background", async () => {
  const cloud = await fixture()
  cloud.records.set(job.name, {
    version: 1,
    workspaceId: "workspace",
    name: job.name,
    revision: 1,
    targetMachineId: "a",
    timezone: "America/New_York",
    job: { ...job, enabled: false },
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      const active = yield* Layer.build(
        cloud.layer("a", Effect.succeed(binding)),
      )
      const port = Context.get(active, Jobs.Persistence)
      const all = yield* port.all
      expect(all).toHaveLength(1)
      expect(all[0]?.timezone).toBe("America/New_York")
      expect(yield* port.assigned({ ...job, enabled: false })).toBe(true)
      const count = cloud.requests.length
      const missing = yield* Layer.build(cloud.layer("a"))
      expect(
        Exit.isFailure(
          yield* Context.get(missing, Jobs.Persistence).all.pipe(
            Effect.provideService(CurrentSession, session),
            Effect.exit,
          ),
        ),
      ).toBe(true)
      const rejected = yield* Layer.build(
        cloud.layer(
          "a",
          Effect.succeed({
            ...binding,
            authority: {
              ...binding.authority,
              beforeAction: Effect.fail(
                new CloudError({
                  operation: "lease",
                  reason: "WrongExecution",
                }),
              ),
            },
          }),
        ),
      )
      expect(
        Exit.isFailure(
          yield* Effect.exit(Context.get(rejected, Jobs.Persistence).all),
        ),
      ).toBe(true)
      expect(cloud.requests).toHaveLength(count)
    }).pipe(Effect.scoped),
  )
})

test("cron tools save before scheduling, reject foreign runs and removals, and background reconciliation ignores foreign assignments", async () => {
  const cloud = await fixture()
  const { cron: _cron, ...oneShot } = job
  cloud.records.set(job.name, {
    version: 1,
    workspaceId: "workspace",
    name: job.name,
    revision: 1,
    targetMachineId: "a",
    timezone: "UTC",
    job: { ...oneShot, at: 4102444800000 },
  })
  const scheduled: Array<string> = []
  const cancelled: Array<string> = []
  const queued: Array<string> = []
  const turns = Turns.of({
    start: () => Effect.succeed({ _tag: "Stopped" }),
    queue: (input) => Effect.sync(() => void queued.push(input.label)),
    schedule: (input) =>
      Effect.sync(() => {
        expect(cloud.records.get(input.label)?.job?.enabled).toBe(true)
        scheduled.push(input.label)
      }),
    cancel: (name) => Effect.sync(() => void cancelled.push(name)),
    scheduled: () => Effect.succeed([]),
  })
  const into = Contributions.empty()
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* KeyValueStore.KeyValueStore
      const context = {
        name: "cron",
        store,
        owners: ["owner"],
        [Contributions.key]: into,
      }
      yield* Layer.build(
        cron.pipe(Layer.provide(Layer.succeed(Plugin.PluginContext, context))),
      )
      const entry = into.toolkits[0]
      if (entry === undefined) return yield* Effect.die("missing cron toolkit")
      const definition = Toolkit.make(...Object.values(entry.toolkit.tools))
      // Contributions erase handler types, but retain the registered toolkit's complete handler context.
      const handlers = Context.makeUnsafe<
        Tool.HandlersFor<Toolkit.Tools<typeof definition>>
      >(entry.context.mapUnsafe)
      const toolkit = yield* Effect.setContext(definition, handlers)
      const call = (name: string, input: Schema.Json) =>
        Effect.setContext(
          toolkit.handle(name, input).pipe(Effect.flatMap(Stream.runCollect)),
          Context.add(entry.context, CurrentSession, session),
        )
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            call("cronUpdate", { name: job.name, enabled: true }),
          ),
        ),
      ).toBe(true)
      expect(
        Exit.isFailure(
          yield* Effect.exit(call("cronRemove", { name: job.name })),
        ),
      ).toBe(true)
      expect(
        Exit.isFailure(yield* Effect.exit(call("cronRun", { name: job.name }))),
      ).toBe(true)
      expect(scheduled).toEqual([])
      expect(cancelled).toEqual([])
      expect(queued).toEqual([])
      const turn: Turn = {
        id: "foreign-turn",
        session: session.session,
        origin: {
          _tag: "Plugin",
          plugin: "cron",
          label: job.name,
          queuedFor: Jobs.timerName(job),
        },
        prompt: job.prompt,
        startedAt: DateTime.makeUnsafe(1),
        resumed: false,
      }
      for (const hook of into.beforeTurn) yield* hook.run(turn)
      for (const hook of into.afterTurn)
        yield* hook.run({
          turn,
          outcome: { _tag: "Answered", text: "Done." },
          steers: [],
          appended: [],
        })
      expect(cloud.records.get(job.name)?.revision).toBe(1)
      expect(cloud.records.get(job.name)?.job?.started).toBeUndefined()
      const listed = yield* call("cronList", {})
      expect(JSON.stringify(listed)).toContain("targetMachineId")
      const scope = yield* Effect.scope
      for (const background of into.background)
        yield* background(scope).pipe(Effect.forkScoped)
      expect(scheduled).toEqual([])
      cloud.faults.raceCreate = true
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            call("cronCreate", {
              name: "race",
              prompt: "Competing job.",
              cron: "0 9 * * *",
            }),
          ),
        ),
      ).toBe(true)
      expect(scheduled).toEqual([])
      yield* call("cronCreate", {
        name: "new",
        prompt: "New job.",
        cron: "0 9 * * *",
      })
      expect(cloud.records.get("new")?.targetMachineId).toBe("b")
      expect(scheduled).toEqual(["new"])
      expect(cloud.privateRecords.size).toBe(0)
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          cloud.layer(
            "b",
            Effect.succeed({
              ...binding,
              execution: {
                ...binding.execution,
                machine: { ...binding.execution.machine, machineId: "b" },
              },
            }),
          ),
          FetchHttpClient.layer,
          Layer.succeed(Turns, turns),
          Layer.succeed(Activity, {
            recent: () => Effect.succeed({ turns: [], next: null }),
          }),
          Layer.succeed(Plugin.Announcements, { publish: () => Effect.void }),
          ChatTest.layer(),
          NodeServices.layer,
          DateTime.layerCurrentZoneNamed("UTC"),
        ),
      ),
      Effect.scoped,
    ),
  )
})
