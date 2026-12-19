import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRequire } from "node:module"
import { Effect, Schema } from "effect"
import { Prompt } from "effect/ai"
import { expect, it } from "vitest"
import * as P from "../src/execution/Protocol.ts"
import { nativeExecutor } from "./fixtures/e2e-native.ts"
import { buildRuntime, faultProxy, ownerToken } from "./fixtures/e2e-runtime.ts"
import {
  historyEvidence,
  imageByteLength,
  makeImage,
  unicodeText,
} from "./fixtures/e2e-history.ts"
import { State as TimerState } from "../src/entities/TimerProtocol.ts"
import { timerId } from "../../src/TimerIdentity.ts"
import { importedTimerScenario } from "./fixtures/e2e-import-scenario.ts"
import { cronResetScenario } from "./fixtures/e2e-cron-reset-scenario.ts"

it(
  "runs shared Cron on executor B using imported C2 and resets its real background process from gateway A",
  cronResetScenario,
  90_000,
)

it(
  "imports unseen timer targets through public approval and releases the production D1 dispatcher",
  importedTimerScenario,
  120_000,
)

it("runs the native executor across HTTP and recovers checkpoints after both process and cloud restarts", async () => {
  const metadata: unknown = createRequire(import.meta.url)(
    "effect/package.json",
  )
  const cloud = await Effect.runPromise(
    Schema.decodeUnknownEffect(Schema.Struct({ version: Schema.String }))(
      metadata,
    ),
  )
  expect(cloud.version).toMatch(/^4\.2\./)
  const rootMetadata: unknown = createRequire(
    new URL("../../proof/cloud/executor-smoke.ts", import.meta.url),
  )("effect/package.json")
  const native = await Effect.runPromise(
    Schema.decodeUnknownEffect(
      Schema.Struct({ version: Schema.String.check(Schema.isPattern(/^4\./)) }),
    )(rootMetadata),
  )
  const image = makeImage()
  const text = unicodeText()
  const expectedHistory = await Effect.runPromise(
    Schema.encodeEffect(Schema.Array(Schema.toCodecJson(Prompt.Message)))([
      Prompt.userMessage({
        content: [Prompt.textPart({ text: "Persisted before native crash" })],
      }),
      Prompt.userMessage({
        content: [
          Prompt.textPart({ text }),
          Prompt.filePart({
            mediaType: "image/png",
            fileName: "original-🖼️.png",
            data: image,
          }),
        ],
      }),
    ]),
  )
  const expectedEvidence = historyEvidence(expectedHistory, image, text)
  const directory = await mkdtemp(join(tmpdir(), "chad-executor-e2e-"))
  const children: ReturnType<typeof nativeExecutor>[] = []
  let runtime: Awaited<ReturnType<typeof buildRuntime>> | undefined
  let proxy: Awaited<ReturnType<typeof faultProxy>> | undefined
  try {
    runtime = await buildRuntime(join(directory, "cloud"))
    expect(runtime.hosted).toEqual(
      expect.arrayContaining(["SessionLive", "TimerLive", "DirectoryLive"]),
    )
    proxy = await faultProxy(await runtime.url)
    const address = proxy.url
    const post = async <A>(
      path: string,
      body: unknown,
      schema: Schema.ConstraintDecoder<A>,
      token = ownerToken,
      machineId?: string,
    ) => {
      const response = await fetch(`${address}${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          ...(machineId === undefined
            ? {}
            : { "x-chad-machine-id": machineId }),
        },
        body: JSON.stringify(body),
      })
      expect(response.status, path).toBe(200)
      const input: unknown = await response.json()
      return Effect.runPromise(Schema.decodeUnknownEffect(schema)(input))
    }
    const registration = await post(
      "/api/machines/register",
      {
        machineId: "native-desktop",
        name: "Native fixture",
        capabilities: ["fixture-plugin"],
      },
      Schema.Struct({ machine: P.Machine, token: Schema.String }),
    )
    await post(
      "/api/sessions/create",
      {
        sessionId: "cross-runtime-session",
        threadId: "cross-runtime-thread",
        machineId: registration.machine.machineId,
      },
      P.Session,
    )
    await post(
      "/api/sessions/admit",
      {
        sessionId: "cross-runtime-session",
        requestKey: "cross-runtime-request",
        turnId: "cross-runtime-turn",
        payload: {
          _tag: "Message",
          text: "Approved cross-runtime fixture",
          source: "owner",
        },
      },
      P.WorkRequest,
    )
    const start = (incarnationId: string, mode: "checkpoint" | "resume") => {
      const process = nativeExecutor({
        url: address,
        machineId: registration.machine.machineId,
        token: registration.token,
        directory: join(directory, "native"),
        incarnationId,
        mode,
      })
      children.push(process)
      return process
    }
    const first = start("native-1", "checkpoint")
    const checkpointed = await first.next()
    expect(checkpointed._tag).toBe("Checkpointed")
    if (checkpointed._tag !== "Checkpointed")
      throw new Error("Missing checkpoint notification")
    expect(checkpointed.effectVersion).toBe(native.version)
    expect(checkpointed.execution.turnId).toBe("cross-runtime-turn")
    expect(checkpointed.history).toEqual(expectedEvidence)
    expect(checkpointed.history.imageBytes).toBe(imageByteLength)
    expect(checkpointed.transportRecords).toBeGreaterThan(100)
    expect(checkpointed.replacementChunks).toBeGreaterThan(1)
    expect(checkpointed.stagedRecords).toBeGreaterThan(0)
    const before = await post(
      "/api/execution/snapshot",
      {
        execution: checkpointed.execution,
        after: null,
        limit: 100,
        expectedRevision: null,
      },
      P.Snapshot,
      registration.token,
      registration.machine.machineId,
    )
    expect(before.committedThrough).toBe(checkpointed.committedThrough)
    expect(before.next).not.toBeNull()
    expect(
      new TextEncoder().encode(JSON.stringify(before)).byteLength,
    ).toBeLessThanOrEqual(512 * 1024)
    expect(
      before.history.every(
        (record) =>
          new TextEncoder().encode(JSON.stringify(record)).byteLength <
          512 * 1024,
      ),
    ).toBe(true)
    expect(before.environment).toEqual({ fixture: "checkpointed" })
    expect(before.usage).toMatchObject({ inputTokens: 7, outputTokens: 3 })
    expect(proxy.drops.get("/api/execution/checkpoint")).toBe(1)
    expect(proxy.droppedBytes.get("/api/execution/checkpoint")).toBeGreaterThan(
      256 * 1024,
    )

    const blocked = start("native-blocked", "resume")
    await expect(blocked.next()).rejects.toThrow("LockHeld")
    expect((await blocked.exited).code).toBe(1)
    expect((await first.stop()).signal).toBe("SIGKILL")

    await runtime.restart()
    proxy.target(await runtime.url)
    const active = await post(
      "/api/sessions/active",
      {
        sessionId: "cross-runtime-session",
      },
      P.Attempt,
    )
    expect(active.execution).toEqual(checkpointed.execution)
    expect(active.state).toBe("Running")
    expect(active.committedThrough).toBe(checkpointed.committedThrough)

    const second = start("native-2", "resume")
    const restored = await second.next()
    expect(restored._tag).toBe("Restored")
    if (restored._tag !== "Restored")
      throw new Error("Missing restored snapshot")
    expect(restored.effectVersion).toBe(native.version)
    expect(restored.execution.turnId).toBe(checkpointed.execution.turnId)
    expect(restored.execution.requestKey).toBe(
      checkpointed.execution.requestKey,
    )
    expect(restored.execution.attemptId).not.toBe(
      checkpointed.execution.attemptId,
    )
    expect(restored.execution.machine.incarnationId).toBe("native-2")
    expect(restored.snapshot.resumed).toBe(true)
    expect(restored.snapshot.committedThrough).toBe(
      checkpointed.committedThrough + 1,
    )
    expect(restored.history).toEqual(expectedEvidence)
    expect(restored.snapshot.environment).toEqual({ fixture: "checkpointed" })
    expect(restored.snapshot.usage).toMatchObject({
      inputTokens: 7,
      outputTokens: 3,
      cacheRead: 1,
      cacheWrite: 2,
    })
    expect(
      (
        await second.next().catch((error: unknown) => {
          throw new Error(
            `${String(error)} ${JSON.stringify(proxy?.rejections)}`,
          )
        })
      )._tag,
    ).toBe("Done")
    expect(await second.exited).toEqual({ code: 0, signal: null })
    expect(proxy.drops.get("/api/execution/complete")).toBe(1)
    const completed = await post(
      "/api/execution/attempt",
      restored.execution,
      P.Attempt,
      registration.token,
      registration.machine.machineId,
    )
    expect(completed.state).toBe("Finished")
    expect(completed.committedThrough).toBe(
      restored.snapshot.committedThrough + 2,
    )
    expect(completed.outcome).toEqual({
      _tag: "Succeeded",
      result: { summary: "cross-runtime complete" },
    })
    const finished = await post(
      "/api/execution/snapshot",
      {
        execution: restored.execution,
        after: null,
        limit: 100,
        expectedRevision: null,
      },
      P.Snapshot,
      registration.token,
      registration.machine.machineId,
    )
    expect(finished.next).not.toBeNull()
    expect(finished.environment).toEqual({ fixture: "resumed" })
    expect(finished.usage).toMatchObject({ inputTokens: 9, outputTokens: 4 })

    const third = start("native-3", "resume")
    expect((await third.next())._tag).toBe("Done")
    expect(await third.exited).toEqual({ code: 0, signal: null })
    const attempts = await post(
      "/api/execution/attempts",
      {
        incarnationId: "native-3",
        after: null,
        limit: 20,
      },
      P.ListAttemptsResult,
      registration.token,
      registration.machine.machineId,
    )
    expect(attempts.attempts).toEqual([])
    expect(attempts.next).toBeNull()
  } finally {
    await Promise.all(children.map((child) => child.stop()))
    await proxy?.close()
    await runtime?.dispose()
    await rm(directory, { recursive: true, force: true })
  }
}, 120_000)

it("synthesizes the production pool graph and dispatches a production timer through its D1-backed session RPC", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chad-production-timer-e2e-"))
  let runtime: Awaited<ReturnType<typeof buildRuntime>> | undefined
  let native: ReturnType<typeof nativeExecutor> | undefined
  try {
    runtime = await buildRuntime(join(directory, "cloud"))
    expect(runtime.hosted).toEqual(
      expect.arrayContaining(["TimerLive", "SessionLive", "DirectoryLive"]),
    )
    const address = await runtime.url
    const post = async <A>(
      path: string,
      body: unknown,
      schema: Schema.ConstraintDecoder<A>,
      token = ownerToken,
      machineId?: string,
    ) => {
      const response = await fetch(new URL(path, address), {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          ...(machineId === undefined
            ? {}
            : { "x-chad-machine-id": machineId }),
        },
        body: JSON.stringify(body),
      })
      expect(response.status, path).toBe(200)
      const input: unknown = await response.json()
      return Effect.runPromise(Schema.decodeUnknownEffect(schema)(input))
    }
    const admitted: Array<{ machineId: string; key: string }> = []
    for (const machineId of [
      "production-timer-machine-a",
      "production-timer-machine-b",
    ]) {
      const registration = await post(
        "/api/machines/register",
        {
          machineId,
          name: "Production timer fixture",
          capabilities: ["fixture-plugin"],
        },
        Schema.Struct({ machine: P.Machine, token: Schema.String }),
      )
      await post(
        "/api/machines/connect",
        {
          machineId: registration.machine.machineId,
          incarnationId: "native-3",
          protocolVersion: 1,
        },
        P.ConnectResult,
        registration.token,
        registration.machine.machineId,
      )
      const target = {
        workspaceId: "production-timer-workspace-λ",
        connectionId: `production-timer-connection-${machineId}`,
        actorId: "production-timer-actor",
        threadId: "production-timer-source-thread",
      }
      await post(
        "/api/connections/configure",
        {
          workspaceId: target.workspaceId,
          connectionId: target.connectionId,
          connectorId: registration.machine.machineId,
          actorIds: [target.actorId],
          expectedRevision: 0,
        },
        Schema.Unknown,
      )
      const session = await post(
        "/api/connections/resolve",
        target,
        P.Session,
        registration.token,
        registration.machine.machineId,
      )
      expect(session.machineId).toBe(registration.machine.machineId)
      await post(
        "/api/machines/capabilities",
        {
          machineId: registration.machine.machineId,
          incarnationId: "native-3",
          capabilities: ["fixture-plugin"],
        },
        P.Machine,
        registration.token,
        registration.machine.machineId,
      )
      native = nativeExecutor({
        url: address.toString(),
        machineId: registration.machine.machineId,
        token: registration.token,
        directory: join(directory, machineId),
        incarnationId: "native-3",
        mode: "timers",
        target,
      })
      const parity = await native.next()
      expect(parity._tag).toBe("Timers")
      if (parity._tag !== "Timers")
        throw new Error("Expected native timer evidence")
      expect(parity.effectVersion).toMatch(/^4\./)
      expect(parity.scheduled).toEqual([
        {
          name: "production-scheduled",
          thread: "discord:production-timer-source-thread",
          prompt: "Production timer dispatch",
        },
      ])
      expect(parity.cancelled).toEqual([])
      expect((await native.exited).code).toBe(0)
      await expect
        .poll(
          async () => {
            const page = await post(
              "/api/execution/work",
              {
                incarnationId: "native-3",
                after: null,
                limit: 20,
              },
              P.ListWorkResult,
              registration.token,
              registration.machine.machineId,
            )
            return page.requests.map((request) => request.requestKey)
          },
          { timeout: 30_000 },
        )
        .toEqual([expect.stringMatching(/^timer-queued\//)])
      const timerState = await post(
        "/api/timers/inspect",
        {
          timerId: timerId(
            machineId,
            "fixture-plugin",
            "production-acceptance",
          ),
        },
        TimerState,
      )
      expect(timerState.active?.run.thread).toBe(session.threadId)
      if (timerState.active === null)
        throw new Error("Expected admitted production timer")
      admitted.push({ machineId, key: timerState.active.run.key })
      const dispatched = await post(
        "/api/execution/work",
        {
          incarnationId: "native-3",
          after: null,
          limit: 20,
        },
        P.ListWorkResult,
        registration.token,
        registration.machine.machineId,
      )
      expect(dispatched.requests).toHaveLength(1)
      expect(dispatched.requests[0]?.requestKey).toBe(
        timerState.active?.run.key,
      )
      expect(dispatched.requests[0]?.sessionId).toBe(session.sessionId)
      expect(dispatched.requests[0]?.payload).toMatchObject({
        _tag: "Plugin",
        plugin: "fixture-plugin",
        input: { prompt: "Production timer dispatch" },
      })
    }
    expect(admitted).toHaveLength(2)
    for (const admission of admitted) {
      const state = await post(
        "/api/timers/inspect",
        {
          timerId: timerId(
            admission.machineId,
            "fixture-plugin",
            "production-acceptance",
          ),
        },
        TimerState,
      )
      expect(state.ownerMachineId).toBe(admission.machineId)
      expect(state.active?.run.key).toBe(admission.key)
    }
  } finally {
    await native?.stop()
    await runtime?.dispose()
    await rm(directory, { recursive: true, force: true })
  }
}, 60_000)
