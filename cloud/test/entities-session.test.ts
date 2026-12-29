import { evictDurableObject, SELF } from "cloudflare:test"
import { env } from "cloudflare:workers"
import { Effect, Redacted } from "effect"
import { expect, test } from "vitest"
import { make } from "../src/entities/PoolClients.ts"
import {
  Admit,
  Control,
  Receive,
  Reset,
} from "../src/entities/SessionProtocol.ts"
import { layerD1 } from "../src/execution/D1.ts"
import * as P from "../src/execution/Protocol.ts"
import { executionRuntimeLive } from "../src/execution/Runtime.ts"
import { Execution, Machines, Sessions } from "../src/execution/Services.ts"
import { D1Binding } from "../src/storage/D1.ts"
import { ExecutionError } from "../src/execution/Errors.ts"

const withD1 = <A, E>(
  effect: Effect.Effect<A, E, Machines | Sessions | Execution>,
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(layerD1),
      Effect.provide(executionRuntimeLive),
      Effect.provideService(D1Binding, env.DB),
    ),
  )

test("propagates expected machine guards through session RPC and entity handlers", async () => {
  const machineA = P.MachineId.make("pool-guard-a")
  const machineB = P.MachineId.make("pool-guard-b")
  const sessionId = P.SessionId.make("pool-guard-session")
  await withD1(
    Effect.gen(function* () {
      const machines = yield* Machines
      const sessions = yield* Sessions
      for (const machineId of [machineA, machineB]) {
        yield* machines.register({
          machineId,
          name: machineId,
          capabilities: [],
          credentialHash: "fixture",
        })
      }
      yield* sessions.create({
        sessionId,
        threadId: P.ThreadId.make("pool-guard-thread"),
        machineId: machineA,
      })
      const reassigned = yield* sessions.reassign({
        sessionId,
        expectedMachineId: machineA,
        machineId: machineB,
        expectedRevision: 0,
      })
      expect(reassigned.machineId).toBe(machineB)
    }),
  )
  const client = make(SELF, Redacted.make("entities-proof")).sessions(sessionId)
  const reason = <E extends { readonly _tag: string }>(
    effect: Effect.Effect<unknown, E>,
  ) =>
    Effect.runPromise(
      effect.pipe(
        Effect.match({
          onFailure: (error) =>
            error instanceof ExecutionError ? error.reason : error._tag,
          onSuccess: () => "UnexpectedSuccess",
        }),
      ),
    )
  const payload: P.AdmitInput = {
    sessionId,
    expectedMachineId: machineA,
    requestKey: P.RequestKey.make("pool-guard-stale"),
    turnId: P.TurnId.make("pool-guard-turn"),
    payload: {
      _tag: "Message",
      text: "Stale authority",
      source: "fixture",
    },
  }
  expect(await reason(client.admit(new Admit(payload)))).toBe("WrongMachine")
  expect(
    await reason(
      client.control(
        new Control({
          sessionId,
          expectedMachineId: machineA,
          operationId: P.OperationId.make("pool-guard-control"),
          control: { _tag: "Stop", reason: "stale authority" },
        }),
      ),
    ),
  ).toBe("WrongMachine")
  expect(
    await reason(
      client.reset(
        new Reset({
          sessionId,
          expectedMachineId: machineA,
          successorId: P.SessionId.make("pool-guard-successor"),
          expectedRevision: 1,
          operationId: P.OperationId.make("pool-guard-reset"),
        }),
      ),
    ),
  ).toBe("WrongMachine")
  expect(
    await reason(
      client.reassign({
        sessionId,
        expectedMachineId: machineA,
        machineId: machineA,
        expectedRevision: 1,
      }),
    ),
  ).toBe("WrongMachine")
  const accepted = await Effect.runPromise(
    client.admit(new Admit({ ...payload, expectedMachineId: machineB })),
  )
  expect(accepted.sessionId).toBe(sessionId)
  const moved = await Effect.runPromise(
    client.reassign({
      sessionId,
      expectedMachineId: machineB,
      machineId: machineA,
      expectedRevision: 2,
    }),
  )
  expect(moved.machineId).toBe(machineA)
  expect(moved.revision).toBe(3)
}, 15000)

test("session mailbox admission survives eviction and replays one D1 work request", async () => {
  const machineId = P.MachineId.make("session-proof-machine")
  const sessionId = P.SessionId.make("session-proof")
  await Effect.runPromise(
    Effect.gen(function* () {
      const machines = yield* Machines
      const sessions = yield* Sessions
      yield* machines.register({
        machineId,
        name: "Session proof",
        capabilities: ["fixture"],
        credentialHash: "sha256:not-a-real-credential",
      })
      yield* sessions.create({
        sessionId,
        threadId: P.ThreadId.make("session-proof-thread"),
        machineId,
      })
    }).pipe(
      Effect.provide(layerD1),
      Effect.provide(executionRuntimeLive),
      Effect.provideService(D1Binding, env.DB),
    ),
  )
  const client = make(SELF, Redacted.make("entities-proof")).sessions(sessionId)
  const payload = new Admit({
    sessionId,
    requestKey: P.RequestKey.make("session-proof-request"),
    turnId: P.TurnId.make("session-proof-turn"),
    payload: { _tag: "Message", text: "Persist this work", source: "fixture" },
  })
  const accepted = await Effect.runPromise(client.admit(payload))
  expect(
    await Effect.runPromise(
      client
        .admit(
          new Admit({
            ...payload,
            payload: {
              _tag: "Message",
              text: "Changed payload",
              source: "fixture",
            },
          }),
        )
        .pipe(
          Effect.match({
            onFailure: (error) =>
              error instanceof ExecutionError ? error.reason : error._tag,
            onSuccess: () => "UnexpectedSuccess",
          }),
        ),
    ),
  ).toBe("RequestConflict")
  await evictDurableObject(
    env.ClusterEntity.getByName(`12:CloudSession${sessionId}`),
  )
  expect(await Effect.runPromise(client.admit(payload))).toEqual(accepted)
  expect(
    await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM execution_requests WHERE request_key = ?",
    )
      .bind(payload.requestKey)
      .first("count"),
  ).toBe(1)
}, 10000)

test("connection receipts retain steering, stop, reset and base-session replay identity", async () => {
  const machineId = P.MachineId.make("receipt-machine")
  const incarnationId = P.IncarnationId.make("receipt-process")
  const sessionId = P.SessionId.make("receipt-base")
  const connector = {
    workspaceId: "receipt-workspace",
    connectionId: "discord",
    connectorId: machineId,
    actorId: "owner",
  }
  await withD1(
    Effect.gen(function* () {
      const machines = yield* Machines
      const sessions = yield* Sessions
      yield* machines.register({
        machineId,
        name: "Receipt machine",
        capabilities: [],
        credentialHash: "sha256:fixture-not-a-real-credential",
      })
      yield* machines.connect(machineId, {
        machineId,
        incarnationId,
        protocolVersion: 1,
      })
      yield* sessions.create({
        machineId,
        sessionId,
        threadId: P.ThreadId.make("receipt-thread"),
      })
    }),
  )
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO persistence_connection_owners (workspace_id, connection_id, connector_id) VALUES (?, ?, ?)",
    ).bind(
      connector.workspaceId,
      connector.connectionId,
      connector.connectorId,
    ),
    env.DB.prepare(
      "INSERT INTO connection_policies (workspace_id, connection_id, actor_ids, revision) VALUES (?, ?, ?, 1)",
    ).bind(
      connector.workspaceId,
      connector.connectionId,
      JSON.stringify([connector.actorId]),
    ),
  ])
  const client = make(SELF, Redacted.make("entities-proof")).sessions(sessionId)
  const metadata = { version: 1, actorId: "owner", source: "discord" }
  const first = new Receive({
    connector,
    machineId,
    sessionId,
    requestKey: P.RequestKey.make("receipt-first"),
    turnId: P.TurnId.make("receipt-first-turn"),
    payload: { _tag: "Message", text: "First", source: "fixture", metadata },
  })
  const admitted = await Effect.runPromise(client.receive(first))
  expect(admitted).toMatchObject({
    _tag: "Admitted",
    request: { sessionId, payload: { metadata } },
  })
  await withD1(
    Effect.gen(function* () {
      const execution = yield* Execution
      const claimed = yield* execution.claim(machineId, {
        requestKey: first.requestKey,
        incarnationId,
        operationId: P.OperationId.make("receipt-claim"),
      })
      expect(claimed._tag).toBe("Granted")
    }),
  )
  const steering = await Effect.runPromise(
    client.receive(
      new Receive({
        ...first,
        requestKey: P.RequestKey.make("receipt-steer"),
        turnId: P.TurnId.make("receipt-steer-turn"),
        payload: {
          _tag: "Message",
          text: "Steer",
          source: "fixture",
          metadata,
        },
      }),
    ),
  )
  expect(steering).toMatchObject({
    _tag: "Steered",
    control: { control: { _tag: "Steer", text: "Steer", metadata } },
  })
  expect(
    await Effect.runPromise(
      client.receive(
        new Receive({
          ...first,
          requestKey: P.RequestKey.make("receipt-stop"),
          turnId: P.TurnId.make("receipt-stop-turn"),
          command: "stop",
        }),
      ),
    ),
  ).toMatchObject({
    _tag: "StopRequested",
    control: { control: { _tag: "Stop" } },
  })
  const reset = new Receive({
    ...first,
    requestKey: P.RequestKey.make("receipt-reset"),
    turnId: P.TurnId.make("receipt-reset-turn"),
    command: "reset",
  })
  const resetReceipt = await Effect.runPromise(client.receive(reset))
  expect(resetReceipt._tag).toBe("Reset")
  if (resetReceipt._tag !== "Reset")
    return expect.fail("Expected reset receipt")
  await evictDurableObject(
    env.ClusterEntity.getByName(`12:CloudSession${sessionId}`),
  )
  expect(await Effect.runPromise(client.receive(reset))).toEqual(resetReceipt)
  expect(await Effect.runPromise(client.receive(first))).toEqual(admitted)
  expect(
    await Effect.runPromise(
      client.receive(
        new Receive({
          ...first,
          requestKey: P.RequestKey.make("receipt-following"),
          turnId: P.TurnId.make("receipt-following-turn"),
          payload: {
            _tag: "Message",
            text: "After reset",
            source: "fixture",
            metadata,
          },
        }),
      ),
    ),
  ).toMatchObject({
    _tag: "Admitted",
    request: {
      sessionId: resetReceipt.session.sessionId,
      payload: { metadata },
    },
  })
  expect(
    await Effect.runPromise(
      client
        .receive(
          new Receive({
            ...first,
            payload: {
              _tag: "Message",
              text: "Changed",
              source: "fixture",
              metadata,
            },
          }),
        )
        .pipe(
          Effect.match({
            onFailure: (error) =>
              error instanceof ExecutionError ? error.reason : error._tag,
            onSuccess: () => "UnexpectedSuccess",
          }),
        ),
    ),
  ).toBe("RequestConflict")
  await env.DB.exec(
    "UPDATE persistence_connection_owners SET ownership_generation = 2",
  )
  expect(
    await Effect.runPromise(
      client.receive(
        new Receive({
          ...first,
          connector: { ...connector, ownershipGeneration: 2 },
        }),
      ),
    ),
  ).toEqual(admitted)
  expect(
    await Effect.runPromise(
      client
        .receive(
          new Receive({
            ...first,
            requestKey: P.RequestKey.make("stale-connector-receipt"),
          }),
        )
        .pipe(Effect.flip),
    ),
  ).toMatchObject({ reason: "Forbidden" })
}, 15000)
