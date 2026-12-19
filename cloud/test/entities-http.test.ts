import { SELF } from "cloudflare:test"
import { env } from "cloudflare:workers"
import { DateTime, Effect, Layer, Redacted, Ref, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import { expect, test } from "vitest"
import {
  AccessTokens,
  Authentication,
  AuthenticationError,
  CredentialCrypto,
} from "../src/auth/Authentication.ts"
import { CredentialCryptoLive } from "../src/auth/Crypto.ts"
import { MachineCredentialsLive } from "../src/auth/Machines.ts"
import { makeHandler } from "../src/entities/Http.ts"
import { layer as poolLayer, PoolClients } from "../src/entities/PoolClients.ts"
import { Page } from "../src/entities/DirectoryProtocol.ts"
import { Queue, State, TimerError } from "../src/entities/TimerProtocol.ts"
import * as RemoteTimers from "../src/entities/RemoteTimers.ts"
import * as RemoteTurnTimers from "../src/entities/RemoteTurnTimers.ts"
import { layerD1 } from "../src/execution/D1.ts"
import * as P from "../src/execution/Protocol.ts"
import { executionRuntimeLive } from "../src/execution/Runtime.ts"
import { Execution, Machines, Sessions } from "../src/execution/Services.ts"
import { authorizeWorkspace } from "../src/http/Routes.ts"
import { D1Binding } from "../src/storage/D1.ts"
import { timerId } from "../../src/TimerIdentity.ts"

const ownerToken = "timer-owner-test-credential-".repeat(3)
const machineToken = "timer-machine-test-credential-".repeat(3)
const machineId = P.MachineId.make("timer-machine-a")
const otherMachineId = P.MachineId.make("timer-machine-b")
const ownedA = timerId(machineId, "fixture", "owned-a")
const ownedB = timerId(otherMachineId, "fixture", "owned-b")
const incarnationId = P.IncarnationId.make("timer-process")
const executionServices = layerD1.pipe(
  Layer.provide(executionRuntimeLive),
  Layer.provide(Layer.succeed(D1Binding, env.DB)),
)
const auth = Authentication.layer({
  ownerToken: Redacted.make(ownerToken),
}).pipe(
  Layer.provide(
    Layer.mergeAll(
      CredentialCryptoLive,
      MachineCredentialsLive.pipe(Layer.provide(executionServices)),
      Layer.succeed(AccessTokens, {
        verify: () =>
          Effect.fail(new AuthenticationError({ reason: "unauthenticated" })),
      }),
    ),
  ),
)
const services = Layer.mergeAll(
  executionServices,
  CredentialCryptoLive,
  auth,
  poolLayer(SELF, Redacted.make("entities-proof")),
)
type Requirements =
  | Authentication
  | CredentialCrypto
  | Execution
  | Machines
  | Sessions
  | PoolClients
const run = <A, E>(effect: Effect.Effect<A, E, Requirements>) =>
  Effect.runPromise(effect.pipe(Effect.provide(services)))

test("running machines control only their timers without owner credentials", async () => {
  const reference = await run(
    Effect.gen(function* () {
      const crypto = yield* CredentialCrypto
      const machines = yield* Machines
      const sessions = yield* Sessions
      const execution = yield* Execution
      const credentialHash = yield* crypto.hash(Redacted.make(machineToken))
      for (const id of [machineId, otherMachineId]) {
        yield* machines.register({
          machineId: id,
          name: id,
          capabilities: ["fixture"],
          credentialHash,
        })
      }
      yield* machines.connect(machineId, {
        machineId,
        incarnationId,
        protocolVersion: 1,
      })
      const sessionId = P.SessionId.make("timer-owner-admitted-session")
      yield* sessions.create({
        sessionId,
        threadId: P.ThreadId.make("timer-owner-admitted-thread"),
        machineId,
      })
      const requestKey = P.RequestKey.make("timer-owner-admitted-request")
      yield* sessions.admit({
        sessionId,
        requestKey,
        turnId: P.TurnId.make("timer-owner-admitted-turn"),
        payload: {
          _tag: "Message",
          text: "Authorized owner work",
          source: "fixture",
        },
      })
      const claim = yield* execution.claim(machineId, {
        requestKey,
        incarnationId,
        operationId: P.OperationId.make("timer-claim"),
      })
      if (claim._tag !== "Granted")
        return yield* Effect.die("Expected running fixture")
      return claim.execution
    }),
  )
  const handle = (incoming: Request) =>
    run(
      Effect.gen(function* () {
        const handler = yield* makeHandler((request) =>
          authorizeWorkspace(request, {
            allowedOrigins: ["https://chad.example"],
          }),
        )
        return yield* handler(incoming).pipe(
          Effect.catchTag("AuthenticationError", () =>
            Effect.succeed(
              Response.json({ error: "forbidden" }, { status: 403 }),
            ),
          ),
        )
      }),
    )
  const send = (
    path: string,
    body: unknown,
    machine: boolean,
    execution = reference,
  ) =>
    handle(
      new Request(`https://chad.example/api/timers/${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${machine ? machineToken : ownerToken}`,
          ...(machine
            ? {
                "x-chad-machine-id": machineId,
                "x-chad-execution": JSON.stringify(execution),
              }
            : {}),
        },
        body: JSON.stringify(body),
      }),
    )
  const definition = (assigned: string) => ({
    at: Date.now() + 60000,
    recurrence: null,
    run: {
      key: `timer-${assigned}`,
      machineId: assigned,
      plugin: "fixture",
      thread: "timer-owner-admitted-thread",
      prompt: "Timer fixture",
      label: "Timer fixture",
      mention: null,
    },
  })
  for (const headers of [
    {},
    {
      "x-chad-timer-scope": JSON.stringify({
        workspaceId: "workspace",
        connectionId: "connection",
        actorId: "owner",
        plugin: "fixture",
      }),
    },
  ]) {
    const response = await handle(
      new Request("https://chad.example/api/timers/list", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${machineToken}`,
          "x-chad-machine-id": machineId,
          ...headers,
        },
        body: JSON.stringify({ after: null, limit: 16 }),
      }),
    )
    expect(response?.status).toBe(403)
  }
  expect(
    (
      await send(
        "save",
        {
          timerId: ownedB,
          command: {
            operationId: "owner-save-b",
            expectedRevision: 0,
            definition: definition(otherMachineId),
          },
        },
        false,
      )
    )?.status,
  ).toBe(200)
  expect(
    (
      await send(
        "save",
        {
          timerId: ownedA,
          command: {
            operationId: "machine-save-a",
            expectedRevision: 0,
            definition: definition(machineId),
          },
        },
        true,
      )
    )?.status,
  ).toBe(200)
  expect(
    (
      await send(
        "save",
        {
          timerId: "forged",
          command: {
            operationId: "forged",
            expectedRevision: 0,
            definition: definition(otherMachineId),
            authorizedMachineId: otherMachineId,
          },
        },
        true,
      )
    )?.status,
  ).toBe(403)
  expect(
    (
      await send(
        "save",
        {
          timerId: ownedB,
          command: {
            operationId: "steal-b",
            expectedRevision: 1,
            definition: definition(machineId),
          },
        },
        true,
      )
    )?.status,
  ).toBe(403)
  expect(
    (
      await send(
        "queue",
        {
          timerId: ownedA,
          command: { run: definition(otherMachineId).run },
        },
        true,
      )
    )?.status,
  ).toBe(403)
  expect((await send("inspect", { timerId: ownedB }, true))?.status).toBe(403)
  expect(
    (
      await send(
        "cancel",
        {
          timerId: ownedB,
          command: { operationId: "cancel-foreign", expectedRevision: 1 },
        },
        true,
      )
    )?.status,
  ).toBe(403)
  const listed = await send(
    "list",
    { after: null, limit: 16, machineId: otherMachineId },
    true,
  )
  expect(listed?.status).toBe(200)
  const page = Schema.decodeUnknownSync(Page)(await listed?.json())
  expect(page.timers.map((entry) => entry.timerId)).toEqual([ownedA])
  const inspected = await send("inspect", { timerId: ownedA }, true)
  expect(inspected?.status).toBe(200)
  expect(
    Schema.decodeUnknownSync(State)(await inspected?.json()).ownerMachineId,
  ).toBe(machineId)
  expect(
    await run(
      Effect.gen(function* () {
        const pool = yield* PoolClients
        const timer = pool.timers(ownedA)
        const before = yield* timer.inspect()
        const result = yield* timer
          .queue(
            new Queue({
              run: {
                ...definition(machineId).run,
                key: "stale-generation-queue",
              },
              authorizedMachineId: machineId,
              authorizedGeneration: before.generation + 1,
            }),
          )
          .pipe(
            Effect.match({
              onFailure: (error) =>
                error instanceof TimerError ? error.reason : error._tag,
              onSuccess: () => "UnexpectedSuccess",
            }),
          )
        expect((yield* timer.inspect()).queued).toEqual(before.queued)
        const replay = {
          run: { ...definition(machineId).run, key: "authorization-replay" },
          authorizedMachineId: machineId,
        }
        yield* timer.queue(new Queue(replay))
        yield* timer.queue(
          new Queue({
            ...replay,
            authorizedGeneration: before.generation + 1000,
          }),
        )
        const after = yield* timer.inspect()
        expect(
          after.queued.filter((entry) => entry.run.key === replay.run.key)
            .length + Number(after.active?.run.key === replay.run.key),
        ).toBe(1)
        return result
      }),
    ),
  ).toBe("RevisionConflict")
  await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* RemoteTimers.make({
        url: new URL("https://chad.example"),
        credential: Redacted.make(machineToken),
        currentExecution: Effect.succeed(reference),
      })
      const sequence = yield* Ref.make(0)
      const timers = RemoteTurnTimers.make({
        client,
        machineId,
        plugin: "fixture",
        operationId: Ref.updateAndGet(sequence, (value) => value + 1).pipe(
          Effect.map((value) => `native-timer-${value}`),
        ),
        encodeThread: (thread: string) => thread,
        decodeThread: (thread) => Effect.succeed(thread),
      })
      const input = {
        name: "native",
        at: DateTime.makeUnsafe(Date.now() + 60000),
        thread: "timer-owner-admitted-thread",
        prompt: "Native scheduling port",
        label: "Native scheduling port",
      }
      yield* timers.schedule(input)
      const scheduled = yield* timers.scheduled()
      expect(scheduled.map((timer) => timer.name).sort()).toEqual([
        "native",
        "owned-a",
      ])
      expect(scheduled.find((timer) => timer.name === "native")?.thread).toBe(
        input.thread,
      )
      yield* timers.queueForTimer("native", input)
      yield* timers.cancel("native")
      expect((yield* timers.scheduled()).map((timer) => timer.name)).toEqual([
        "owned-a",
      ])
    }).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(
        FetchHttpClient.Fetch,
        async (input, init) =>
          (await handle(new Request(input, init))) ??
          new Response(null, { status: 404 }),
      ),
    ),
  )
  expect(
    (
      await send(
        "cancel",
        {
          timerId: ownedA,
          command: { operationId: "cancel-own", expectedRevision: 1 },
        },
        true,
      )
    )?.status,
  ).toBe(200)
  expect(
    (
      await send("inspect", { timerId: ownedA }, true, {
        ...reference,
        turnId: P.TurnId.make("wrong-turn"),
      })
    )?.status,
  ).toBe(403)
  expect(
    (
      await send(
        "save",
        {
          timerId: ownedA,
          command: {
            operationId: "owner-reassigned-a",
            expectedRevision: 2,
            definition: definition(otherMachineId),
          },
        },
        false,
      )
    )?.status,
  ).toBe(403)
  expect(
    (
      await send(
        "cancel",
        {
          timerId: ownedA,
          command: { operationId: "cancel-own", expectedRevision: 1 },
        },
        true,
      )
    )?.status,
  ).toBe(200)
  const unchanged = await send("inspect", { timerId: ownedA }, true)
  expect(
    Schema.decodeUnknownSync(State)(await unchanged?.json()),
  ).toMatchObject({
    ownerMachineId: machineId,
    revision: 2,
    desired: null,
  })
  await run(
    Effect.gen(function* () {
      const execution = yield* Execution
      yield* execution.complete(machineId, {
        execution: reference,
        operationId: P.OperationId.make("timer-finished"),
        outcome: { _tag: "Succeeded", result: null },
        checkpoint: { firstSequence: 0, events: [] },
      })
    }),
  )
  expect(
    (
      await send(
        "save",
        {
          timerId: "after-completion",
          command: {
            operationId: "not-running",
            expectedRevision: 0,
            definition: definition(machineId),
          },
        },
        true,
      )
    )?.status,
  ).toBe(403)
}, 20000)
