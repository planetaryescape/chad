import {
  abortAllDurableObjects,
  evictDurableObject,
  reset,
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
} from "cloudflare:test"
import { env } from "cloudflare:workers"
import { Effect, Redacted, Schema } from "effect"
import { afterEach, expect, test } from "vitest"
import {
  occurrenceKey,
  type Run,
  Save,
  Seed,
  State,
  TimerError,
} from "../src/entities/TimerProtocol.ts"
import { DispatchState } from "./fixtures/entities-dispatch-protocol.ts"
import { make as makePoolClients } from "../src/entities/PoolClients.ts"
import { timerId } from "../../src/TimerIdentity.ts"

declare global {
  namespace Cloudflare {
    interface Env {
      ClusterEntity: DurableObjectNamespace
    }
  }
}

const Success = Schema.Struct({
  _tag: Schema.Literal("Exit"),
  exit: Schema.Struct({
    _tag: Schema.Literal("Success"),
    value: Schema.optionalKey(Schema.Unknown),
  }),
})

let sequence = 0
const call = async (id: string, tag: string, payload: unknown = null) => {
  const response = await SELF.fetch("https://entities.invalid/rpc", {
    method: "POST",
    headers: {
      authorization: "Bearer entities-proof",
      "content-type": "application/ndjson",
    },
    body:
      JSON.stringify({
        _tag: "Request",
        id: String(sequence++),
        tag,
        payload: { entityId: id, payload, headers: {} },
        headers: [],
      }) + "\n",
  })
  expect(response.status).toBe(200)
  const text = new TextDecoder().decode(await response.arrayBuffer())
  for (const line of text.trim().split("\n")) {
    const frame: unknown = JSON.parse(line)
    if (Schema.is(Success)(frame)) return frame.exit.value
  }
  return expect.fail(`No successful Cluster reply: ${text}`)
}
const timer = async (id: string) =>
  Schema.decodeUnknownSync(State)(await call(id, "CloudTimer.inspect"))
const dispatch = async (id: string) =>
  Schema.decodeUnknownSync(DispatchState)(
    await call(id, "EntitiesDispatch.inspect"),
  )
const stub = (id: string) => env.ClusterEntity.getByName(`10:CloudTimer${id}`)
const run = (key: string): Run => ({
  key,
  machineId: "fixture-machine",
  plugin: "cron",
  thread: "fixture-thread",
  prompt: "fixture prompt",
  label: "fixture label",
  mention: null,
})
const finish = (id: string, key: string) =>
  call(id, "EntitiesDispatch.finish", { key, completedAt: Date.now() })

afterEach(reset)

test("import seeds hold through eviction and resume automatically under the matching open gate", async () => {
  const id = timerId("fixture-machine", "cron", "imported")
  const clients = makePoolClients(SELF, Redacted.make("entities-proof"))
  const imported = {
    workspaceId: "seed-workspace",
    importId: "seed-import",
    sourceDigest: "a".repeat(64),
    planDigest: "b".repeat(64),
  }
  await env.DB.prepare(
    "INSERT INTO import_gate (id,workspace_id,import_id,source_digest,plan_digest,phase,revision,receipt_id) VALUES (1,?,?,?,?, 'Staging',1,NULL)",
  )
    .bind(
      imported.workspaceId,
      imported.importId,
      imported.sourceDigest,
      imported.planDigest,
    )
    .run()
  const command = new Seed({
    operationId: "seed-once",
    ownerMachineId: "fixture-machine",
    definition: { run: run("original-imported-key"), at: 0, recurrence: null },
    import: imported,
  })
  expect(await Effect.runPromise(clients.timers(id).seed(command))).toBe(1)
  await evictDurableObject(stub(id))
  expect(await Effect.runPromise(clients.timers(id).seed(command))).toBe(1)
  expect(await timer(id)).toMatchObject({
    wakeAt: expect.any(Number),
    active: null,
    queued: [],
  })
  await call(id, "CloudTimer.wake", { generation: 1, at: 0 })
  expect((await dispatch(id)).runs).toEqual([])
  await env.DB.prepare(
    "UPDATE import_gate SET phase='Open',revision=2,receipt_id=? WHERE id=1",
  )
    .bind("c".repeat(64))
    .run()
  await expect
    .poll(async () => (await dispatch(id)).runs.map((entry) => entry.key), {
      timeout: 10000,
    })
    .toEqual(["original-imported-key"])
  expect(
    await Effect.runPromise(
      clients
        .timers(id)
        .seed(
          new Seed({
            ...command,
            definition: {
              run: run("original-imported-key"),
              at: 1,
              recurrence: null,
            },
          }),
        )
        .pipe(
          Effect.match({
            onFailure: (error) =>
              error instanceof TimerError ? error.reason : error._tag,
            onSuccess: () => "UnexpectedSuccess",
          }),
        ),
    ),
  ).toBe("OperationConflict")
})

test("persisted Cluster delivery deduplicates, waits for DeliverAt and survives eviction", async () => {
  const id = "delayed"
  const at = Date.now() + 2000
  const command = {
    operationId: "schedule",
    expectedRevision: 0,
    definition: { run: run("scheduled"), at, recurrence: null },
  }
  expect(
    await Promise.all([
      Effect.runPromise(
        makePoolClients(SELF, Redacted.make("entities-proof"))
          .timers(id)
          .save(new Save(command)),
      ),
      Effect.runPromise(
        makePoolClients(SELF, Redacted.make("entities-proof"))
          .timers(id)
          .save(new Save(command)),
      ),
    ]),
  ).toEqual([1, 1])
  expect((await timer(id)).revision).toBe(1)
  const pool = makePoolClients(SELF, Redacted.make("entities-proof"))
  expect(
    await Effect.runPromise(
      pool
        .timers(id)
        .save(
          new Save({
            ...command,
            definition: { ...command.definition, at: at + 60000 },
          }),
        )
        .pipe(
          Effect.match({
            onFailure: (error) =>
              error instanceof TimerError ? error.reason : error._tag,
            onSuccess: () => "UnexpectedSuccess",
          }),
        ),
    ),
  ).toBe("OperationConflict")
  expect((await timer(id)).revision).toBe(1)
  expect((await timer(id)).desired?.at).toBe(at)
  expect(
    (await Effect.runPromise(pool.list({ after: null, limit: 1 }))).timers.map(
      (entry) => entry.timerId,
    ),
  ).toEqual([id])
  await evictDurableObject(
    env.ClusterEntity.getByName("19:CloudTimerDirectoryworkspace"),
  )
  expect(
    (await Effect.runPromise(pool.list({ after: null, limit: 1 }))).timers.map(
      (entry) => entry.timerId,
    ),
  ).toEqual([id])
  expect((await dispatch(id)).runs).toEqual([])
  expect(Date.now()).toBeLessThan(at)
  await evictDurableObject(stub(id))
  await expect
    .poll(async () => (await dispatch(id)).runs.length, { timeout: 10000 })
    .toBe(1)
  const key = occurrenceKey(id, 1, at)
  expect((await dispatch(id)).runs.map((value) => value.key)).toEqual([key])
  await evictDurableObject(stub(id))
  expect(await call(id, "CloudTimer.save", command)).toBe(1)
  await call(id, "CloudTimer.cancel", {
    operationId: "cancel",
    expectedRevision: 1,
  })
  expect((await timer(id)).active?.run.key).toBe(key)
  await finish(id, key)
  await expect
    .poll(async () => (await timer(id)).active, { timeout: 10000 })
    .toBeNull()
  expect((await dispatch(id)).runs).toHaveLength(1)
  const page = await Effect.runPromise(pool.list({ after: null, limit: 1 }))
  expect(page.timers).toEqual([])
  expect(
    await Effect.runPromise(pool.list({ after: page.next, limit: 1 })),
  ).toEqual({ timers: [], next: null })
}, 30000)

test("holds inactive plugins, replaces before admission and preserves one ordered run lane", async () => {
  const id = "lane"
  await call(id, "EntitiesDispatch.setReady", { value: false })
  const overdue = Date.now() - 60000
  await call(id, "CloudTimer.save", {
    operationId: "old",
    expectedRevision: 0,
    definition: {
      run: run("old"),
      at: overdue,
      recurrence: { cron: "* * * * * *", timezone: "UTC" },
    },
  })
  expect((await timer(id)).active).toBeNull()
  await call(id, "CloudTimer.save", {
    operationId: "replacement",
    expectedRevision: 1,
    definition: {
      run: run("new"),
      at: overdue,
      recurrence: { cron: "* * * * * *", timezone: "UTC" },
    },
  })
  await evictDurableObject(stub(id))
  await call(id, "EntitiesDispatch.setReady", { value: true })
  await expect
    .poll(async () => (await dispatch(id)).runs.length, { timeout: 10000 })
    .toBe(1)
  const scheduled = occurrenceKey(id, 2, overdue)
  expect((await dispatch(id)).runs[0]?.key).toBe(scheduled)
  await call(id, "CloudTimer.queue", { run: run("queued-1") })
  await call(id, "CloudTimer.queue", { run: run("queued-1") })
  await call(id, "CloudTimer.queue", { run: run("queued-2") })
  expect((await dispatch(id)).runs).toHaveLength(1)
  expect((await timer(id)).queued.map((value) => value.run.key)).toEqual([
    "queued-1",
    "queued-2",
  ])
  const completedAt = Date.now()
  await finish(id, scheduled)
  await expect
    .poll(async () => (await dispatch(id)).runs.length, { timeout: 10000 })
    .toBe(2)
  expect((await timer(id)).desired?.at).toBeGreaterThan(completedAt)
  expect((await dispatch(id)).runs[1]?.key).toBe("queued-1")
  await call(id, "CloudTimer.cancel", {
    operationId: "cancel",
    expectedRevision: 2,
  })
  await finish(id, "queued-1")
  await expect
    .poll(async () => (await dispatch(id)).runs.length, { timeout: 10000 })
    .toBe(3)
  expect((await dispatch(id)).runs[2]?.key).toBe("queued-2")
  await finish(id, "queued-2")
  await expect
    .poll(async () => (await timer(id)).active, { timeout: 10000 })
    .toBeNull()
  expect((await timer(id)).desired).toBeNull()
  expect((await dispatch(id)).runs).toHaveLength(3)
}, 30000)

test("cancelling held work prevents admission after recovery", async () => {
  const id = "cancel-held"
  await call(id, "EntitiesDispatch.setReady", { value: false })
  await call(id, "CloudTimer.save", {
    operationId: "save",
    expectedRevision: 0,
    definition: {
      run: run("held"),
      at: Date.now() - 1000,
      recurrence: null,
    },
  })
  const before = await timer(id)
  await call(id, "CloudTimer.cancel", {
    operationId: "cancel",
    expectedRevision: 1,
  })
  await evictDurableObject(stub(id))
  await call(id, "EntitiesDispatch.setReady", { value: true })
  await call(id, "CloudTimer.wake", { generation: before.generation, at: 0 })
  const state = await timer(id)
  expect(state.desired).toBeNull()
  expect(state.active).toBeNull()
  expect((await dispatch(id)).runs).toEqual([])
}, 10000)

test.each([
  "ControlCommitted",
  "QueuedWritten",
  "AdmittedWritten",
  "DispatchObserved",
  "CompletionObserved",
  "CompletionWritten",
  "WakeWritten",
  "WakeArmed",
])(
  "recovers a hard object restart at %s without another admission",
  async (point) => {
    const id = `crash-${point}`
    const object = stub(id)
    await runInDurableObject(object, async (_instance, state) => {
      await state.storage.put("entities/fault", point)
    })
    const at = Date.now() - 60000
    const key = occurrenceKey(id, 1, at)
    await call(id, "CloudTimer.saveDiscard", {
      operationId: "save-before-crash",
      expectedRevision: 0,
      definition: {
        run: run("restart"),
        at,
        recurrence: null,
      },
    })
    if (point === "CompletionObserved" || point === "CompletionWritten") {
      await expect
        .poll(async () => (await dispatch(id)).runs.length, { timeout: 10000 })
        .toBe(1)
      await finish(id, key)
    }
    await expect
      .poll(
        () =>
          runInDurableObject(object, (_instance, state) =>
            state.storage.get("entities/reached"),
          ),
        { timeout: 10000 },
      )
      .toBe(point)
    expect(
      await runInDurableObject(object, (_instance, state) =>
        state.storage.getAlarm(),
      ),
    ).not.toBeNull()
    await abortAllDurableObjects()
    expect(await runDurableObjectAlarm(stub(id))).toBe(true)
    await expect
      .poll(async () => (await dispatch(id)).runs.length, { timeout: 10000 })
      .toBe(1)
    expect((await dispatch(id)).runs[0]?.key).toBe(key)
    await finish(id, key)
    await expect
      .poll(async () => (await timer(id)).active, { timeout: 10000 })
      .toBeNull()
    expect((await dispatch(id)).runs).toHaveLength(1)
  },
  30000,
)

test.each(["DirectoryWritten", "DirectoryForwarded"])(
  "recovers timer inventory and delivery after %s",
  async (point) => {
    const id = `directory-${point}`
    const directory = () =>
      env.ClusterEntity.getByName("19:CloudTimerDirectoryworkspace")
    await runInDurableObject(directory(), async (_instance, state) => {
      await state.storage.put("entities/fault", point)
    })
    const at = Date.now() - 1000
    await call("workspace", "CloudTimerDirectory.saveDiscard", {
      timerId: id,
      command: {
        operationId: "directory-save",
        expectedRevision: 0,
        definition: { run: run("directory"), at, recurrence: null },
      },
    })
    await expect
      .poll(
        () =>
          runInDurableObject(directory(), (_instance, state) =>
            state.storage.get("entities/reached"),
          ),
        { timeout: 10000 },
      )
      .toBe(point)
    await abortAllDurableObjects()
    expect(await runDurableObjectAlarm(directory())).toBe(true)
    await expect
      .poll(async () => (await dispatch(id)).runs.length, { timeout: 10000 })
      .toBe(1)
    const pool = makePoolClients(SELF, Redacted.make("entities-proof"))
    expect(
      (
        await Effect.runPromise(pool.list({ after: null, limit: 16 }))
      ).timers.map((entry) => entry.timerId),
    ).toEqual([id])
    await finish(id, occurrenceKey(id, 1, at))
    await expect
      .poll(async () => (await timer(id)).active, { timeout: 10000 })
      .toBeNull()
    expect((await dispatch(id)).runs).toHaveLength(1)
  },
  30000,
)
