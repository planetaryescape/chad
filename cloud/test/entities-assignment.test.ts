import { env } from "cloudflare:workers"
import { sql } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { expect, test } from "vitest"
import {
  Connections,
  layer as connectionsLayer,
} from "../src/connections/Connections.ts"
import { layer as admissionLayer } from "../src/connections/AdmissionD1.ts"
import {
  PluginTurns,
  layer as turnsLayer,
} from "../src/connections/PluginTurns.ts"
import {
  CronStore,
  CronThreadAssignment,
  layer as cronLayer,
} from "../src/cron/Store.ts"
import { layer as assignmentLayer } from "../src/entities/CronThreadAssignmentD1.ts"
import { layerD1 } from "../src/execution/D1.ts"
import { D1ExecutionStore } from "../src/execution/D1Store.ts"
import * as P from "../src/execution/Protocol.ts"
import { executionRuntimeLive } from "../src/execution/Runtime.ts"
import { Machines, Sessions } from "../src/execution/Services.ts"
import { layer as connectionStoreLayer } from "../src/persistence/ConnectionStore.ts"
import { D1Binding } from "../src/storage/D1.ts"

const database = Layer.merge(
  Layer.succeed(D1Binding, env.DB),
  executionRuntimeLive,
)
const foundation = Layer.mergeAll(
  layerD1,
  D1ExecutionStore.layer,
  connectionStoreLayer,
).pipe(Layer.provideMerge(database))
const assignments = assignmentLayer.pipe(Layer.provide(database))
const cron = cronLayer.pipe(Layer.provide(assignments), Layer.provide(database))
const turns = turnsLayer.pipe(Layer.provide(foundation))
const connections = connectionsLayer.pipe(
  Layer.provide(admissionLayer.pipe(Layer.provide(foundation))),
  Layer.provide(foundation),
)

test("gateway and executor roles share one canonical conversation and fence a racing explicit cron assignment", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sessions = yield* Sessions
      const machines = yield* Machines
      const ingress = yield* Connections
      const plugin = yield* PluginTurns
      const jobs = yield* CronStore
      const assignment = yield* CronThreadAssignment
      const store = yield* D1ExecutionStore
      const gatewayId = P.MachineId.make("assignment-gateway")
      const executorId = P.MachineId.make("assignment-executor")
      for (const machineId of [gatewayId, executorId]) {
        yield* machines.register({
          machineId,
          name: machineId,
          capabilities: ["cron", "fixture"],
          credentialHash: "fixture-not-a-credential",
        })
      }
      const target = {
        workspaceId: "assignment-workspace",
        connectionId: "discord",
        actorId: "owner",
        threadId: "racing-source",
      }
      const owner = { workspaceId: target.workspaceId, connectorId: gatewayId }
      yield* ingress.configure({
        workspaceId: target.workspaceId,
        connectionId: target.connectionId,
        connectorId: gatewayId,
        actorIds: [target.actorId],
        expectedRevision: 0,
      })
      const stale = yield* assignment.guard({
        workspaceId: target.workspaceId,
        sourceThread: `discord:${target.threadId}`,
        targetMachineId: executorId,
      })
      const original = yield* plugin.ingress(owner, target)
      expect(original.machineId).toBe(gatewayId)
      expect(
        yield* store
          .atomic([
            sql`INSERT INTO execution_guards (key, valid) VALUES (1, CASE WHEN ${stale} THEN 1 ELSE 0 END)`,
            sql`DELETE FROM execution_guards WHERE key = 1`,
            sql`INSERT INTO cron_jobs (workspace_id,name,job_id,target_machine_id,timezone,revision,enabled,job)
        VALUES (${target.workspaceId},'race-denied','race-id',${executorId},'UTC',1,1,'{}')`,
          ])
          .pipe(
            Effect.match({
              onFailure: (error) => error.reason,
              onSuccess: () => "UnexpectedSuccess",
            }),
          ),
      ).toBe("RevisionConflict")
      expect(
        yield* jobs.get({
          workspaceId: target.workspaceId,
          name: "race-denied",
        }),
      ).toBeNull()
      expect(
        yield* assignment
          .guard({
            workspaceId: target.workspaceId,
            sourceThread: `discord:${target.threadId}`,
            targetMachineId: executorId,
          })
          .pipe(
            Effect.match({
              onFailure: (error) => error.reason,
              onSuccess: () => "UnexpectedSuccess",
            }),
          ),
      ).toBe("session_assignment_required")
      const unseen = { ...target, threadId: "explicit-unseen-source" }
      expect(yield* plugin.current(executorId, unseen)).toBeNull()
      expect(
        yield* plugin.resolve(executorId, unseen).pipe(
          Effect.match({
            onFailure: (error) => error.reason,
            onSuccess: () => "UnexpectedSuccess",
          }),
        ),
      ).toBe("Forbidden")
      const record = yield* jobs.save(
        { _tag: "Owner" },
        {
          workspaceId: target.workspaceId,
          name: "explicit-job",
          targetMachineId: executorId,
          timezone: "UTC",
          expectedRevision: 0,
          job: {
            name: "explicit-job",
            id: "explicit-job-id",
            at: 1000,
            prompt: "Explicit job",
            thread: `discord:${unseen.threadId}`,
            enabled: true,
            notify: false,
            failures: 0,
          },
        },
      )
      const assigned = yield* plugin.ingress(owner, unseen)
      expect(assigned.machineId).toBe(executorId)
      expect(yield* plugin.current(executorId, unseen)).toEqual(assigned)
      expect(yield* plugin.gatewayCurrent(owner, unseen)).toEqual(assigned)
      expect(
        yield* plugin.current(gatewayId, unseen).pipe(
          Effect.match({
            onFailure: (error) => error.reason,
            onSuccess: () => "UnexpectedSuccess",
          }),
        ),
      ).toBe("WrongMachine")
      expect(
        yield* plugin
          .gatewayCurrent({ ...owner, connectorId: executorId }, unseen)
          .pipe(
            Effect.match({
              onFailure: (error) => error.reason,
              onSuccess: () => "UnexpectedSuccess",
            }),
          ),
      ).toBe("forbidden")
      const message = {
        ...unseen,
        messageId: "routed-message",
        text: "Route to assigned executor",
      }
      const receipt = yield* ingress.ingest(owner, message)
      expect(receipt._tag).toBe("Admitted")
      if (receipt._tag !== "Admitted")
        return yield* Effect.die("Missing routed admission")
      expect(receipt.request.sessionId).toBe(assigned.sessionId)
      expect((yield* sessions.get(receipt.request.sessionId)).machineId).toBe(
        executorId,
      )
      yield* sessions.cancelPending(receipt.request.requestKey)
      const paused = yield* jobs.save(
        { _tag: "Owner" },
        {
          workspaceId: target.workspaceId,
          name: record.name,
          targetMachineId: executorId,
          timezone: "UTC",
          expectedRevision: record.revision,
          job: {
            name: "explicit-job",
            id: "explicit-job-id",
            at: 1000,
            prompt: "Explicit job",
            thread: `discord:${unseen.threadId}`,
            enabled: false,
            notify: false,
            failures: 0,
          },
        },
      )
      expect(
        yield* jobs
          .retarget(
            { _tag: "Owner" },
            {
              workspaceId: target.workspaceId,
              name: record.name,
              expectedRevision: paused.revision,
              targetMachineId: gatewayId,
            },
          )
          .pipe(
            Effect.match({
              onFailure: (error) => error.reason,
              onSuccess: () => "UnexpectedSuccess",
            }),
          ),
      ).toBe("session_assignment_required")
      const current = yield* sessions.get(assigned.sessionId)
      const moved = yield* sessions.reassign({
        sessionId: current.sessionId,
        expectedRevision: current.revision,
        machineId: gatewayId,
      })
      expect(moved.sessionId).toBe(assigned.sessionId)
      expect(moved.threadId).toBe(assigned.threadId)
      yield* jobs.retarget(
        { _tag: "Owner" },
        {
          workspaceId: target.workspaceId,
          name: record.name,
          expectedRevision: paused.revision,
          targetMachineId: gatewayId,
        },
      )
      expect(yield* ingress.ingest(owner, message)).toEqual(receipt)
      yield* store.atomic([
        sql`UPDATE persistence_connection_owners SET connector_id = ${executorId}, ownership_generation = 2
          WHERE workspace_id = ${target.workspaceId} AND connection_id = ${target.connectionId}`,
        sql`UPDATE persistence_connection_records SET connector_id = ${executorId}
          WHERE workspace_id = ${target.workspaceId} AND connection_id = ${target.connectionId}`,
      ])
      expect(yield* plugin.current(gatewayId, unseen)).toEqual(moved)
      expect(yield* plugin.resolve(gatewayId, unseen)).toEqual(moved)
      expect(
        yield* ingress.ingest(
          { ...owner, connectorId: executorId, ownershipGeneration: 2 },
          message,
        ),
      ).toEqual(receipt)
      expect(
        (yield* plugin.gatewayCurrent(owner, unseen).pipe(Effect.flip)).reason,
      ).toBe("forbidden")
    }).pipe(
      Effect.provide(
        Layer.mergeAll(foundation, assignments, cron, turns, connections),
      ),
    ),
  )
})
