import { env } from "cloudflare:workers"
import { eq, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Effect, Layer } from "effect"
import { expect, test } from "vitest"
import { cronJobs } from "../src/cron/schema.ts"
import { cronAdmissionGuard } from "../src/execution/CronAdmissionD1.ts"
import { layerD1 } from "../src/execution/D1.ts"
import { D1ExecutionStore } from "../src/execution/D1Store.ts"
import * as P from "../src/execution/Protocol.ts"
import { executionRuntimeLive } from "../src/execution/Runtime.ts"
import { Machines, Sessions } from "../src/execution/Services.ts"
import { seedMappingRows } from "../src/entities/TimerTargetsD1.ts"
import {
  connectionOwners,
  connectionRecords,
} from "../src/persistence/schema.ts"
import { D1Binding } from "../src/storage/D1.ts"

const database = Layer.merge(
  Layer.succeed(D1Binding, env.DB),
  executionRuntimeLive,
)

test("shared cron admission fences immutable job identity and retargeting while preserving paused manual runs and accepted replay", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sessions = yield* Sessions
      const machines = yield* Machines
      const store = yield* D1ExecutionStore
      const db = drizzle(env.DB)
      const target = {
        workspaceId: "cron-fence-workspace",
        connectionId: "discord",
        actorId: "owner",
        threadId: "cron-source-channel",
      }
      const gatewayId = P.MachineId.make("cron-fence-a")
      const executorId = P.MachineId.make("cron-fence-b")
      for (const suffix of ["a", "b"]) {
        const machineId = P.MachineId.make(`cron-fence-${suffix}`)
        yield* machines.register({
          machineId,
          name: suffix,
          capabilities: ["cron"],
          credentialHash: "fixture-not-a-credential",
        })
      }
      const first = yield* sessions.create({
        machineId: gatewayId,
        sessionId: P.SessionId.make("cron-fence-original-session"),
        threadId: P.ThreadId.make("cron-fence-original-thread"),
      })
      yield* Effect.promise(() =>
        db
          .insert(connectionRecords)
          .values(seedMappingRows(gatewayId, target, first))
          .run(),
      )
      yield* Effect.promise(() =>
        db
          .insert(connectionOwners)
          .values({
            workspaceId: target.workspaceId,
            connectionId: target.connectionId,
            connectorId: gatewayId,
          })
          .run(),
      )
      const name = "shared#daily"
      const jobId = "original#job"
      yield* Effect.promise(() =>
        db
          .insert(cronJobs)
          .values({
            workspaceId: target.workspaceId,
            name,
            jobId,
            targetMachineId: first.machineId,
            timezone: "UTC",
            revision: 1,
            enabled: false,
            job: JSON.stringify({
              name,
              id: jobId,
              thread: `discord:${target.threadId}`,
            }),
          })
          .run(),
      )
      const admission = (
        owner: P.Session,
        key: string,
        scheduledAt?: number,
      ): P.AdmitInput => ({
        sessionId: owner.sessionId,
        expectedMachineId: owner.machineId,
        requestKey: P.RequestKey.make(key),
        turnId: P.TurnId.make(key),
        prompt: "Original queued prompt",
        payload: {
          _tag: "Plugin",
          plugin: "cron",
          input: {
            name: `${name}#${jobId}`,
            label: name,
            ...(scheduledAt === undefined ? {} : { scheduledAt }),
          },
        },
      })
      const manual = admission(first, "cron-manual-original")
      const accepted = yield* sessions.admit(manual)
      const scheduled = admission(first, "cron-scheduled-original", 1000)
      expect(
        yield* sessions.admit(scheduled).pipe(
          Effect.match({
            onFailure: (error) => error._tag,
            onSuccess: () => "UnexpectedSuccess",
          }),
        ),
      ).toBe("ExecutionStorageError")
      const pending = yield* sessions.get(first.sessionId)
      expect(
        yield* sessions
          .reassign({
            sessionId: pending.sessionId,
            expectedRevision: pending.revision,
            machineId: executorId,
          })
          .pipe(
            Effect.match({
              onFailure: (error) => error.reason,
              onSuccess: () => "UnexpectedSuccess",
            }),
          ),
      ).toBe("UnresolvedAttempt")
      expect((yield* store.request(manual.requestKey)).state).toBe("Pending")
      expect((yield* sessions.get(first.sessionId)).machineId).toBe(gatewayId)
      yield* sessions.cancelPending(manual.requestKey)
      const stale = yield* cronAdmissionGuard(first, manual.payload)
      if (stale === null)
        return yield* Effect.die("Missing cron admission guard")
      const beforeAssignment = yield* sessions.get(first.sessionId)
      const second = yield* sessions.reassign({
        sessionId: first.sessionId,
        machineId: executorId,
        expectedRevision: beforeAssignment.revision,
      })
      expect(second.sessionId).toBe(first.sessionId)
      expect(second.threadId).toBe(first.threadId)
      yield* Effect.promise(() =>
        db
          .update(cronJobs)
          .set({
            targetMachineId: second.machineId,
            enabled: true,
            revision: 2,
          })
          .where(eq(cronJobs.workspaceId, target.workspaceId))
          .run(),
      )
      const current = yield* sessions.get(first.sessionId)
      expect(
        yield* store
          .commit(
            current,
            [
              sql`INSERT INTO execution_requests (request_key,session_id,turn_id,payload,prompt,state,created_at,admission_sequence)
        VALUES ('cron-race-blocked',${first.sessionId},'cron-race-blocked',
          ${JSON.stringify(manual.payload)},'Original queued prompt','Pending',0,${current.revision + 1})`,
            ],
            undefined,
            stale,
          )
          .pipe(
            Effect.match({
              onFailure: (error) => error.reason,
              onSuccess: () => "UnexpectedSuccess",
            }),
          ),
      ).toBe("RevisionConflict")
      expect(yield* sessions.get(first.sessionId)).toEqual(current)
      expect(
        yield* sessions.admit(scheduled).pipe(
          Effect.match({
            onFailure: (error) => error.reason,
            onSuccess: () => "UnexpectedSuccess",
          }),
        ),
      ).toBe("WrongMachine")
      expect(
        yield* sessions.admit(admission(second, "cron-target-b", 1000)),
      ).toMatchObject({
        sessionId: second.sessionId,
      })
      expect(yield* sessions.admit(manual)).toEqual(accepted)
      expect(
        yield* sessions
          .admit({
            ...admission(second, "cron-generic-forbidden"),
            payload: { _tag: "Plugin", plugin: "cron", input: { label: name } },
          })
          .pipe(
            Effect.match({
              onFailure: (error) => error.reason,
              onSuccess: () => "UnexpectedSuccess",
            }),
          ),
      ).toBe("Forbidden")
    }).pipe(
      Effect.provide(
        Layer.merge(layerD1, D1ExecutionStore.layer).pipe(
          Layer.provide(database),
        ),
      ),
    ),
  )
})
