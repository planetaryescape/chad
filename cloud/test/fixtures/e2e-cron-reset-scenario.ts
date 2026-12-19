import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Schema } from "effect"
import { expect } from "vitest"
import * as P from "../../src/execution/Protocol.ts"
import { Receipt } from "../../src/connections/Admission.ts"
import { State } from "../../src/entities/TimerProtocol.ts"
import { timerId } from "../../../src/TimerIdentity.ts"
import { exportTables, importThroughHttp } from "./e2e-import.ts"
import { nativeExecutor } from "./e2e-native.ts"
import { buildRuntime, faultProxy, ownerToken } from "./e2e-runtime.ts"

export const cronResetScenario = async () => {
  const directory = await mkdtemp(join(tmpdir(), "chad-cron-reset-e2e-"))
  let runtime: Awaited<ReturnType<typeof buildRuntime>> | undefined
  let native: ReturnType<typeof nativeExecutor> | undefined
  let proxy: Awaited<ReturnType<typeof faultProxy>> | undefined
  try {
    runtime = await buildRuntime(join(directory, "cloud"))
    const address = await runtime.url
    const post = async <A>(
      path: string,
      body: unknown,
      schema: Schema.ConstraintDecoder<A>,
      credentials?: { readonly token: string; readonly machineId: string },
    ) => {
      const response = await fetch(new URL(path, address), {
        method: "POST",
        headers: {
          authorization: `Bearer ${credentials?.token ?? ownerToken}`,
          "content-type": "application/json",
          ...(credentials === undefined
            ? {}
            : { "x-chad-machine-id": credentials.machineId }),
        },
        body: JSON.stringify(body),
      })
      const input: unknown = await response.json()
      expect(response.status, `${path}: ${JSON.stringify(input)}`).toBe(200)
      return Effect.runPromise(Schema.decodeUnknownEffect(schema)(input))
    }
    const register = async (machineId: string) => {
      const registration = await post(
        "/api/machines/register",
        {
          machineId,
          name: machineId,
          capabilities: ["cron", "fixture-plugin", "observer"],
        },
        Schema.Struct({ machine: P.Machine, token: Schema.String }),
      )
      const credentials = { machineId, token: registration.token }
      await post(
        "/api/machines/connect",
        {
          machineId,
          incarnationId: `process-${machineId}`,
          protocolVersion: 1,
        },
        P.ConnectResult,
        credentials,
      )
      return credentials
    }
    const gateway = await register("cron-gateway-a")
    const executor = await register("cron-executor-b")
    const target = {
      workspaceId: "production-shared-cron",
      connectionId: "c1-default",
      actorId: "cron-owner",
      threadId: "pending-chat-thread",
    }
    for (const connectionId of ["c1-default", "c2-imported"]) {
      await post(
        "/api/connections/configure",
        {
          workspaceId: target.workspaceId,
          connectionId,
          connectorId: gateway.machineId,
          actorIds: [target.actorId],
          expectedRevision: 0,
        },
        Schema.Unknown,
      )
    }
    proxy = await faultProxy(address)
    proxy.drops.set("/api/execution/checkpoint", 1)
    proxy.drops.set("/api/execution/complete", 1)
    native = nativeExecutor({
      url: proxy.url,
      ...executor,
      directory: join(directory, "native"),
      incarnationId: `process-${executor.machineId}`,
      mode: "native-cron",
      target,
      sourceConnectionId: "c2-imported",
    })
    const ready = await native.next()
    expect(ready._tag).toBe("ChatReady")
    if (ready._tag !== "ChatReady") throw new Error("Missing external chat")
    target.threadId = ready.threadId
    const job = {
      name: "shared-production-job",
      id: "stable-shared-id",
      prompt: "Shared cron stays on executor B",
      cron: "0 0 1 1 *",
      timezone: "UTC",
      thread: `discord:${target.threadId}`,
      enabled: true,
      notify: false,
      failures: 0,
    }
    const imported = await importThroughHttp(
      address,
      ownerToken,
      exportTables({
        timers: [
          {
            plugin: "cron",
            name: `${job.name}#${job.id}`,
            cron: job.cron,
            timezone: "UTC",
            thread: job.thread,
            prompt: job.prompt,
            label: job.name,
            mention: null,
            next_run: Date.now() + 86_400_000,
          },
        ],
        plugin_kv_cron: [
          {
            id: job.name,
            value: new TextEncoder().encode(JSON.stringify(job)),
            value_type: 0,
          },
        ],
      }),
      {
        workspaceId: target.workspaceId,
        importId: "production-shared-cron-import",
        sourceId: "production-shared-cron-source",
        sessions: [],
        timers: [
          {
            plugin: "cron",
            name: `${job.name}#${job.id}`,
            machineId: executor.machineId,
          },
        ],
        namespaces: [],
        retained: [],
        cronTimezone: "UTC",
        cronMachines: [{ name: job.name, machineId: executor.machineId }],
        timerTargets: [
          {
            machineId: executor.machineId,
            plugin: "cron",
            sourceThread: job.thread,
            connectionId: "c2-imported",
            actorId: target.actorId,
          },
        ],
        quiescence: {
          confirmedStopped: true,
          stoppedAt: Date.now(),
          evidence: "Fixture has no live source",
        },
      },
    )
    await imported.release(address)
    await native.command("Activate")
    const activated = await native.next()
    expect(activated._tag).toBe("NativeReady")
    if (activated._tag !== "NativeReady")
      throw new Error("Missing native readiness")
    expect(activated.plugins, activated.diagnostic).toContain("cron")
    await post(
      "/api/execution/resets/list",
      {
        identity: {
          machineId: executor.machineId,
          incarnationId: `process-${executor.machineId}`,
        },
        limit: 20,
      },
      Schema.Unknown,
      executor,
    )
    const inspect = () =>
      post(
        "/api/timers/inspect",
        {
          timerId: timerId(executor.machineId, "cron", `${job.name}#${job.id}`),
        },
        State,
      )
    await expect
      .poll(async () => (await inspect()).desired?.run.thread, {
        timeout: 15_000,
      })
      .toEqual(expect.stringMatching(/^chat-thread:/))
    const scheduled = await inspect()
    const canonical = scheduled.desired?.run.thread
    const ordinary = await post(
      "/api/connections/resolve",
      {
        ...target,
        connectionId: "c2-imported",
      },
      P.Session,
      executor,
    )
    expect(
      (
        await post(
          "/api/connections/current",
          {
            ...target,
            connectionId: "c2-imported",
          },
          Schema.Struct({ session: Schema.NullOr(P.Session) }),
          gateway,
        )
      ).session,
    ).toEqual(ordinary)
    expect(ordinary.machineId).toBe(executor.machineId)
    expect(ordinary.threadId).toBe(canonical)
    expect(scheduled.ownerMachineId).toBe(executor.machineId)
    await native.command("QueueCron")
    expect(
      await native.next().catch((error: unknown) => {
        throw new Error(`${String(error)} ${JSON.stringify(proxy?.rejections)}`)
      }),
    ).toEqual({
      _tag: "NativeCronQueued",
      name: job.name,
      targetMachineId: executor.machineId,
    })
    expect(
      proxy.timerRequests.some(
        (request) =>
          request.path === "/api/timers/resolve" &&
          request.background &&
          request.status === 200,
      ),
    ).toBe(true)
    expect(
      (
        await post(
          "/api/connections/current",
          target,
          Schema.Struct({ session: Schema.NullOr(P.Session) }),
          gateway,
        )
      ).session,
    ).toBeNull()
    const work = (credentials = executor) =>
      post(
        "/api/execution/work",
        {
          incarnationId: `process-${credentials.machineId}`,
          after: null,
          limit: 20,
        },
        P.ListWorkResult,
        credentials,
      )
    await expect
      .poll(async () => (await work()).requests.length, { timeout: 15_000 })
      .toBe(1)
    expect((await work()).requests[0]?.sessionId).toBe(ordinary.sessionId)
    expect((await work(gateway)).requests).toEqual([])
    await native.command("Pass")
    const running = await native.next()
    expect(running._tag).toBe("NativeRunning")
    if (running._tag !== "NativeRunning")
      throw new Error("Missing cron native turn")
    const tasks = async (execution: P.ExecutionRef) => {
      const snapshot = await post(
        "/api/execution/snapshot",
        {
          execution,
          after: null,
          limit: 100,
          expectedRevision: null,
        },
        P.Snapshot,
        executor,
      )
      return Effect.runPromise(
        Schema.decodeUnknownEffect(
          Schema.Struct({
            tasks: Schema.Array(
              Schema.Struct({ id: Schema.String, kind: Schema.String }),
            ),
            taskRevision: Schema.Int,
            producerIncarnation: Schema.String,
          }),
        )(snapshot.nativeState),
      )
    }
    expect(running.execution.sessionId).toBe(ordinary.sessionId)
    expect(running.connectionId).toBe("c2-imported")
    expect(running.actorId).toBe(target.actorId)
    expect(running.canonical).toBe(canonical)
    const pidFile = join(
      directory,
      "native",
      "sessions",
      encodeURIComponent(ordinary.sessionId).replaceAll(".", "%2E"),
      "background-pid",
    )
    await expect
      .poll(async () => readFile(pidFile, "utf8").catch(() => ""), {
        timeout: 10_000,
      })
      .toMatch(/^\d+$/)
    const pid = Number(await readFile(pidFile, "utf8"))
    const alive = () => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    expect(alive()).toBe(true)
    await expect
      .poll(async () => (await tasks(running.execution)).tasks.length, {
        timeout: 10_000,
      })
      .toBe(1)
    const taskState = await tasks(running.execution)
    expect(taskState.producerIncarnation).toBe(`process-${executor.machineId}`)
    expect(taskState.taskRevision).toBeGreaterThan(0)
    await native.command("Continue")
    const afterStart = await native.next()
    expect(afterStart).toMatchObject({
      _tag: "NativeHook",
      event: "after-start",
      sessionId: ordinary.sessionId,
    })
    if (afterStart._tag !== "NativeHook")
      throw new Error("Missing afterTurn start")
    const reset = await post(
      "/api/connections/ingest",
      {
        ...target,
        connectionId: "c2-imported",
        messageId: "production-active-reset",
        command: "reset",
        text: "reset",
      },
      Receipt,
      gateway,
    )
    expect(reset._tag).toBe("Reset")
    if (reset._tag !== "Reset") throw new Error("Missing cross-role reset")
    expect(reset.session.machineId).toBe(executor.machineId)
    const gatewayClaim = await fetch(
      new URL("/api/execution/resets/claim", address),
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${gateway.token}`,
          "x-chad-machine-id": gateway.machineId,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          identity: {
            machineId: gateway.machineId,
            incarnationId: `process-${gateway.machineId}`,
          },
          sessionId: reset.session.sessionId,
          operationId: reset.reset.operationId,
        }),
      },
    )
    expect(gatewayClaim.status).toBe(403)
    await expect.poll(alive, { timeout: 10_000 }).toBe(false)
    const endedTaskWrite = await fetch(
      new URL("/api/execution/tasks", address),
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${executor.token}`,
          "x-chad-machine-id": executor.machineId,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          identity: {
            machineId: executor.machineId,
            incarnationId: `process-${executor.machineId}`,
          },
          sessionId: ordinary.sessionId,
          taskRevision: taskState.taskRevision + 1,
          tasks: [],
        }),
      },
    )
    expect(endedTaskWrite.status).toBe(409)
    await native.command("ReleaseAfter")
    const completedReset = [
      await native.next(),
      await native.next(),
      await native.next(),
    ]
    const completedHooks = completedReset.filter(
      (message) => message._tag === "NativeHook",
    )
    expect(completedHooks[0], JSON.stringify(completedReset)).toMatchObject({
      _tag: "NativeHook",
      event: "after-end",
      sessionId: ordinary.sessionId,
      calls: afterStart.calls,
    })
    expect(
      completedReset.find((message) => message._tag === "NativePass"),
    ).toBeDefined()
    expect(completedHooks[1], JSON.stringify(completedReset)).toMatchObject({
      _tag: "NativeHook",
      event: "reset",
      sessionId: reset.session.sessionId,
      calls: afterStart.calls,
    })
    await native.command("ResetPass")
    await native.command("Stats")
    expect(await native.next()).toEqual({
      _tag: "NativeStats",
      resets: 1,
      calls: afterStart.calls,
    })
    await native.command("QueueCron")
    expect((await native.next())._tag).toBe("NativeCronQueued")
    await expect
      .poll(async () => (await work()).requests.length, { timeout: 15_000 })
      .toBe(1)
    const startIdleTurn = async () => {
      if (native === undefined) throw new Error("Missing native executor")
      for (let pass = 0; pass < 3; pass++) {
        await native.command("Pass")
        const message = await native.next()
        if (message._tag === "NativeRunning") return message
        expect(message, JSON.stringify(message)).toMatchObject({
          _tag: "NativePass",
          succeeded: true,
        })
      }
      throw new Error("Queued successor was not executed after reconciliation")
    }
    const idleTurn = await startIdleTurn()
    expect(idleTurn).toMatchObject({
      _tag: "NativeRunning",
      execution: { sessionId: reset.session.sessionId },
      connectionId: "c2-imported",
    })
    const idlePidFile = join(
      directory,
      "native",
      "sessions",
      encodeURIComponent(reset.session.sessionId).replaceAll(".", "%2E"),
      "background-pid",
    )
    await expect
      .poll(async () => readFile(idlePidFile, "utf8").catch(() => ""), {
        timeout: 10_000,
      })
      .toMatch(/^\d+$/)
    const idlePid = Number(await readFile(idlePidFile, "utf8"))
    const idleAlive = () => {
      try {
        process.kill(idlePid, 0)
        return true
      } catch {
        return false
      }
    }
    expect(idleAlive()).toBe(true)
    await native.command("Continue")
    const idleCompleted = [
      await native.next(),
      await native.next(),
      await native.next(),
    ]
    const idleHooks = idleCompleted.filter(
      (message) => message._tag === "NativeHook",
    )
    const idleAfterStart = idleHooks[0]
    expect(idleAfterStart).toMatchObject({
      _tag: "NativeHook",
      event: "after-start",
    })
    if (idleAfterStart === undefined) throw new Error("Missing idle afterTurn")
    expect(idleHooks[1]).toMatchObject({
      _tag: "NativeHook",
      event: "after-end",
    })
    expect(
      idleCompleted.find((message) => message._tag === "NativePass"),
    ).toMatchObject({
      _tag: "NativePass",
      succeeded: true,
    })
    expect(idleAlive()).toBe(true)
    const idleReset = await post(
      "/api/connections/ingest",
      {
        ...target,
        connectionId: "c2-imported",
        messageId: "production-idle-reset",
        command: "reset",
        text: "reset",
      },
      Receipt,
      gateway,
    )
    expect(idleReset._tag).toBe("Reset")
    if (idleReset._tag !== "Reset") throw new Error("Missing idle reset")
    await expect.poll(idleAlive, { timeout: 10_000 }).toBe(false)
    expect(await native.next()).toMatchObject({
      _tag: "NativeHook",
      event: "reset",
      sessionId: idleReset.session.sessionId,
      calls: idleAfterStart.calls,
    })
    await native.command("ResetPass")
    await native.command("Stats")
    expect(await native.next()).toEqual({
      _tag: "NativeStats",
      resets: 2,
      calls: idleAfterStart.calls,
    })
    expect((await work()).requests).toEqual([])
    await native.command("Stop")
    expect((await native.exited).code).toBe(0)
  } finally {
    if (native !== undefined) {
      const child = native
      await child
        .command("Stop")
        .then(() => child.exited)
        .catch(() => child.stop())
    }
    await proxy?.close()
    await runtime?.dispose()
    await rm(directory, { recursive: true, force: true })
  }
}
