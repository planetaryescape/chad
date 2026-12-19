import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { Effect, Schema } from "effect"
import { expect } from "vitest"
import { timerId } from "../../../src/TimerIdentity.ts"
import * as P from "../../src/execution/Protocol.ts"
import { State } from "../../src/entities/TimerProtocol.ts"
import { exportTimers, importThroughHttp } from "./e2e-import.ts"
import { nativeExecutor } from "./e2e-native.ts"
import { buildRuntime, faultProxy, ownerToken } from "./e2e-runtime.ts"

export const importedTimerScenario = async () => {
  const directory = await mkdtemp(join(tmpdir(), "chad-imported-timer-e2e-"))
  let runtime: Awaited<ReturnType<typeof buildRuntime>> | undefined
  let native: ReturnType<typeof nativeExecutor> | undefined
  let proxy: Awaited<ReturnType<typeof faultProxy>> | undefined
  try {
    runtime = await buildRuntime(join(directory, "cloud"))
    const machineId = "imported-timer-machine"
    const target = {
      workspaceId: "imported-timer-workspace",
      connectionId: "imported-timer-discord",
      actorId: "imported-timer-owner",
      threadId: "never-seen-native-thread",
    }
    const post = async <A>(
      path: string,
      body: unknown,
      schema: Schema.ConstraintDecoder<A>,
      token = ownerToken,
      machine = false,
    ) => {
      if (runtime === undefined) throw new Error("Missing production runtime")
      const response = await fetch(new URL(path, await runtime.url), {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          ...(machine ? { "x-chad-machine-id": machineId } : {}),
        },
        body: JSON.stringify(body),
      })
      const input: unknown = await response.json()
      expect(response.status, `${path}: ${JSON.stringify(input)}`).toBe(200)
      return Effect.runPromise(Schema.decodeUnknownEffect(schema)(input))
    }
    const registration = await post(
      "/api/machines/register",
      {
        machineId,
        name: "Imported timer native fixture",
        capabilities: ["fixture-plugin"],
      },
      Schema.Struct({ machine: P.Machine, token: Schema.String }),
    )
    await post(
      "/api/machines/connect",
      {
        machineId,
        incarnationId: "imported-native",
        protocolVersion: 1,
      },
      P.ConnectResult,
      registration.token,
      true,
    )
    await post(
      "/api/connections/configure",
      {
        workspaceId: target.workspaceId,
        connectionId: target.connectionId,
        connectorId: machineId,
        actorIds: [target.actorId],
        expectedRevision: 0,
      },
      Schema.Unknown,
    )
    proxy = await faultProxy(await runtime.url)
    proxy.drops.set("/api/execution/checkpoint", 1)
    proxy.drops.set("/api/execution/complete", 1)
    native = nativeExecutor({
      url: proxy.url,
      machineId,
      token: registration.token,
      directory: join(directory, "native"),
      incarnationId: "imported-native",
      mode: "native-timers",
      target,
    })
    const chatReady = await native.next()
    expect(chatReady._tag).toBe("ChatReady")
    if (chatReady._tag !== "ChatReady")
      throw new Error("Missing external ChatTest fixture")
    expect(chatReady.externalPlatform).toBe("effect/chat ChatTest")
    target.threadId = chatReady.threadId
    const futureAt = Date.now() + 45_000
    const recurrenceHour = (Math.floor(Date.now() / 3_600_000) + 2) % 24
    const queuedKeys = [
      "source-run-second-lexically",
      "source-run-first-lexically",
    ]
    const text = exportTimers(
      [
        {
          plugin: "fixture-plugin",
          name: "imported-overdue",
          cron: `0 ${recurrenceHour} * * *`,
          timezone: "UTC",
          thread: `discord:${target.threadId}`,
          prompt: "Imported overdue prompt",
          label: "Imported overdue",
          mention: target.actorId,
          next_run: 60_000,
        },
        {
          plugin: "fixture-plugin",
          name: "imported-future",
          cron: null,
          timezone: null,
          thread: `discord:${target.threadId}`,
          prompt: "Imported future prompt",
          label: "Imported future",
          mention: target.actorId,
          next_run: futureAt,
        },
      ],
      queuedKeys.map((key) => ({
        request_id: key,
        kind: 0,
        entity_type: "TimerRuns",
        entity_id: "fixture-plugin/imported-queue",
        tag: "run",
        processed: 0,
        payload: JSON.stringify({
          key,
          plugin: "fixture-plugin",
          name: "imported-queue",
          thread: `discord:${target.threadId}`,
          prompt: key,
          label: "Imported queue",
        }),
      })),
    )
    const imported = await importThroughHttp(
      await runtime.url,
      ownerToken,
      text,
      {
        workspaceId: target.workspaceId,
        importId: "production-timer-import",
        sourceId: "native-timer-source",
        sessions: [],
        namespaces: [],
        retained: [],
        timers: ["imported-overdue", "imported-future"].map((name) => ({
          plugin: "fixture-plugin",
          name,
          machineId,
        })),
        queuedTimers: [
          { plugin: "fixture-plugin", name: "imported-queue", machineId },
        ],
        quiescence: {
          confirmedStopped: true,
          stoppedAt: Date.now(),
          evidence: "Fixture export has no live source process",
        },
        timerTargets: [
          {
            machineId,
            plugin: "fixture-plugin",
            sourceThread: `discord:${target.threadId}`,
            connectionId: target.connectionId,
            actorId: target.actorId,
          },
        ],
      },
    )
    const inspect = (name: string) =>
      post(
        "/api/timers/inspect",
        {
          timerId: timerId(machineId, "fixture-plugin", name),
        },
        State,
      )
    const work = () =>
      post(
        "/api/execution/work",
        {
          incarnationId: "imported-native",
          after: null,
          limit: 20,
        },
        P.ListWorkResult,
        registration.token,
        true,
      )
    const overdue = await inspect("imported-overdue")
    const future = await inspect("imported-future")
    expect(overdue.desired?.at).toBe(60_000)
    expect(future.desired?.at).toBe(futureAt)
    const pausedWork = async () => {
      if (runtime === undefined) throw new Error("Missing production runtime")
      const response = await fetch(
        new URL("/api/execution/work", await runtime.url),
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${registration.token}`,
            "x-chad-machine-id": machineId,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            incarnationId: "imported-native",
            after: null,
            limit: 20,
          }),
        },
      )
      expect(response.status).toBe(503)
    }
    await pausedWork()
    await expect
      .poll(async () => (await inspect("imported-overdue")).generation, {
        timeout: 10_000,
      })
      .toBeGreaterThan(overdue.generation)
    expect((await inspect("imported-overdue")).active).toBeNull()
    expect((await inspect("imported-overdue")).desired?.at).toBe(60_000)
    expect(
      (await inspect("imported-queue")).queued.map(({ run }) => run.key),
    ).toEqual(queuedKeys)
    await runtime.restart()
    proxy.target(await runtime.url)
    await pausedWork()
    expect((await inspect("imported-overdue")).active).toBeNull()
    const releasedAt = Date.now()
    await imported.release(await runtime.url)
    await expect
      .poll(
        async () =>
          (await work()).requests.some(
            (request) => request.requestKey === overdue.desired?.run.key,
          ),
        {
          timeout: 30_000,
        },
      )
      .toBe(true)
    const dispatched = (await work()).requests.find(
      (request) => request.requestKey === overdue.desired?.run.key,
    )
    expect(dispatched?.createdAt).toBeGreaterThanOrEqual(releasedAt)
    expect(dispatched?.payload).toMatchObject({
      _tag: "Plugin",
      plugin: "fixture-plugin",
      input: {
        thread: overdue.desired?.run.thread,
        prompt: "Imported overdue prompt",
        scheduledAt: 60_000,
      },
    })
    expect((await inspect("imported-future")).desired?.at).toBe(futureAt)
    const finished: string[] = []
    const first = queuedKeys[0]
    const second = queuedKeys[1]
    if (first === undefined || second === undefined)
      throw new Error("Missing queue fixture keys")
    let overdueCompletedAt = 0
    const runNativePass = async () => {
      if (native === undefined || proxy === undefined)
        throw new Error("Missing native composition")
      await native.command("Pass")
      for (;;) {
        const message = await native.next()
        if (message._tag === "NativePass") {
          expect(message.succeeded, message.diagnostic).toBe(true)
          return
        }
        expect(message._tag).toBe("NativeRunning")
        if (message._tag !== "NativeRunning")
          throw new Error("Missing actual native turn")
        expect(finished).not.toContain(message.execution.requestKey)
        expect(message.thread).toBe(`discord:${target.threadId}`)
        expect(message.canonical).toBe(overdue.desired?.run.thread)
        expect(message.connectionId).toBe(target.connectionId)
        expect(message.actorId).toBe(target.actorId)
        const authorized = proxy.timerRequests.filter(
          (request) =>
            request.execution?.attemptId === message.execution.attemptId,
        )
        expect(
          authorized.some(
            (request) =>
              request.path === "/api/timers/save" && request.status === 200,
          ),
        ).toBe(true)
        expect(
          authorized.some(
            (request) =>
              request.path === "/api/timers/cancel" && request.status === 200,
          ),
        ).toBe(true)
        expect(authorized.every((request) => !request.background)).toBe(true)
        if (message.name === "imported-overdue") {
          expect(message.scheduledAt).toBe(60_000)
          expect((await inspect("imported-overdue")).desired?.at).toBe(60_000)
          overdueCompletedAt = Date.now()
        }
        if (message.execution.requestKey === first) {
          expect(
            (await work()).requests.some(
              (request) => request.requestKey === second,
            ),
          ).toBe(false)
          expect((await inspect("imported-queue")).active?.run.key).toBe(first)
          expect(
            (await inspect("imported-queue")).queued.map(({ run }) => run.key),
          ).toEqual([second])
        }
        if (message.execution.requestKey === second) {
          expect(finished).toContain(first)
          expect((await inspect("imported-queue")).active?.run.key).toBe(second)
        }
        if (message.name !== "imported-future") {
          expect(message.listed).toEqual(
            expect.arrayContaining([
              {
                name: "imported-future",
                thread: `discord:${target.threadId}`,
                prompt: "Imported future prompt",
              },
            ]),
          )
        } else {
          expect(message.scheduledAt).toBe(futureAt)
        }
        finished.push(message.execution.requestKey)
        await native.command("Continue")
      }
    }
    for (let pass = 0; pass < 3 && finished.length < 3; pass++) {
      await expect
        .poll(async () => (await work()).requests.length, { timeout: 10_000 })
        .toBeGreaterThan(0)
      await runNativePass()
    }
    expect(finished).toEqual(
      expect.arrayContaining([first, second, overdue.desired?.run.key]),
    )
    expect(finished).toHaveLength(3)
    expect(overdueCompletedAt).toBeGreaterThan(0)
    await expect
      .poll(async () => (await inspect("imported-overdue")).desired?.at ?? 0, {
        timeout: 10_000,
      })
      .toBeGreaterThan(overdueCompletedAt)
    expect(
      ((await inspect("imported-overdue")).desired?.at ?? 1) % 86_400_000,
    ).toBe(recurrenceHour * 3_600_000)
    expect(Date.now()).toBeLessThan(futureAt)
    expect(
      (await work()).requests.some(
        (request) => request.requestKey === future.desired?.run.key,
      ),
    ).toBe(false)
    await expect
      .poll(
        async () =>
          (await work()).requests.some(
            (request) => request.requestKey === future.desired?.run.key,
          ),
        { timeout: 60_000 },
      )
      .toBe(true)
    const futureWork = (await work()).requests.find(
      (request) => request.requestKey === future.desired?.run.key,
    )
    if (futureWork === undefined) throw new Error("Missing future work")
    expect(futureWork.createdAt).toBeGreaterThanOrEqual(futureAt)
    expect(futureWork.payload).toMatchObject({
      _tag: "Plugin",
      input: { scheduledAt: futureAt, prompt: "Imported future prompt" },
    })
    await runNativePass()
    expect(finished).toContain(futureWork.requestKey)
    await runtime.restart()
    proxy.target(await runtime.url)
    await imported.release(await runtime.url)
    expect((await work()).requests).toEqual([])
    for (const requestKey of finished) {
      const replay = await post(
        "/api/execution/claim",
        {
          incarnationId: "imported-native",
          requestKey,
          operationId: randomUUID(),
        },
        P.ClaimResult,
        registration.token,
        true,
      )
      expect(replay._tag).toBe("AlreadyFinished")
    }
    await native.command("QueueSecurity")
    expect((await native.next())._tag).toBe("NativeQueued")
    expect(
      proxy.timerRequests.some(
        (request) =>
          request.path === "/api/timers/queue" &&
          request.background &&
          request.execution === null &&
          request.status === 200,
      ),
    ).toBe(true)
    await expect
      .poll(async () => (await work()).requests.length, { timeout: 10_000 })
      .toBe(1)
    await native.command("Pass")
    const running = await native.next()
    expect(running._tag).toBe("NativeRunning")
    if (running._tag !== "NativeRunning")
      throw new Error("Missing rejection execution")
    await post(
      "/api/machines/connect",
      {
        machineId,
        incarnationId: "rejected-native",
        protocolVersion: 1,
      },
      P.ConnectResult,
      registration.token,
      true,
    )
    const beforeRejection = proxy.timerRequests.length
    await native.command("Reject")
    const rejection = await native.next()
    expect(rejection).toEqual({ _tag: "NativeRejected", rejected: true })
    const rejectedPass = await native.next()
    expect(rejectedPass).toMatchObject({
      _tag: "NativePass",
      succeeded: false,
      rejected: true,
    })
    expect(proxy.timerRequests).toHaveLength(beforeRejection)
    await native.command("Stop")
    expect((await native.exited).code).toBe(0)
  } finally {
    await native?.stop()
    await proxy?.close()
    await runtime?.dispose()
    await rm(directory, { recursive: true, force: true })
  }
}
