import { env } from "cloudflare:workers"
import { SELF } from "cloudflare:test"
import { drizzle } from "drizzle-orm/d1"
import { Effect, Layer, Redacted } from "effect"
import { expect, test } from "vitest"
import {
  PluginTurns,
  layer as pluginTurnsLayer,
} from "../src/connections/PluginTurns.ts"
import { connectionPolicies } from "../src/connections/schema.ts"
import { layerD1 } from "../src/execution/D1.ts"
import { D1ExecutionStore } from "../src/execution/D1Store.ts"
import * as P from "../src/execution/Protocol.ts"
import { executionRuntimeLive } from "../src/execution/Runtime.ts"
import { Execution, Machines, Sessions } from "../src/execution/Services.ts"
import {
  ConnectionStore,
  layer as connectionLayer,
} from "../src/persistence/ConnectionStore.ts"
import { D1Binding } from "../src/storage/D1.ts"
import { TimerAuthority } from "../src/entities/TimerAuthority.ts"
import {
  layer as authorityLayer,
  targetImportLayer,
} from "../src/entities/TimerAuthorityD1.ts"
import { TimerTargetImport, remember } from "../src/entities/TimerTargetsD1.ts"
import {
  TimerImport,
  layer as timerImportLayer,
} from "../src/entities/TimerImportD1.ts"
import { Seed } from "../src/entities/TimerProtocol.ts"
import { timerRequestPayload } from "../src/entities/TimerPayload.ts"
import { make as makePoolClients } from "../src/entities/PoolClients.ts"
import { timerId } from "../../src/TimerIdentity.ts"
import { cronJobs } from "../src/cron/schema.ts"

const database = Layer.merge(
  Layer.succeed(D1Binding, env.DB),
  executionRuntimeLive,
)
const foundation = Layer.mergeAll(
  layerD1,
  D1ExecutionStore.layer,
  connectionLayer,
).pipe(Layer.provideMerge(database))
const turns = pluginTurnsLayer.pipe(Layer.provide(foundation))
const imports = timerImportLayer.pipe(Layer.provide(foundation))
const authority = authorityLayer.pipe(
  Layer.provide(Layer.mergeAll(foundation, turns, imports)),
)
const targets = targetImportLayer.pipe(
  Layer.provide(Layer.mergeAll(foundation, authority, imports)),
)

test("D1 timer authority restricts background scope and follows canonical reset successors", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const machines = yield* Machines
      const connections = yield* ConnectionStore
      const plugin = yield* PluginTurns
      const timers = yield* TimerAuthority
      const sessions = yield* Sessions
      const machineId = P.MachineId.make("authority-machine")
      yield* machines.register({
        machineId,
        name: "Authority machine",
        capabilities: ["fixture", "cron"],
        credentialHash: "fixture-not-a-credential",
      })
      const incarnationId = P.IncarnationId.make("authority-process")
      yield* machines.connect(machineId, {
        machineId,
        incarnationId,
        protocolVersion: 1,
      })
      yield* machines.reportCapabilities(machineId, {
        machineId,
        incarnationId,
        capabilities: ["fixture", "cron"],
      })
      const target = {
        workspaceId: "authority-workspace",
        connectionId: "discord",
        threadId: "original-channel",
        actorId: "owner",
      }
      yield* connections.designate(
        { workspaceId: target.workspaceId, connectorId: machineId },
        { connectionId: target.connectionId },
      )
      yield* Effect.promise(() =>
        drizzle(env.DB)
          .insert(connectionPolicies)
          .values({
            workspaceId: target.workspaceId,
            connectionId: target.connectionId,
            actorIds: JSON.stringify(["owner"]),
            revision: 1,
          })
          .run(),
      )
      expect(yield* plugin.current(machineId, target)).toBeNull()
      const session = yield* plugin.resolve(machineId, target)
      yield* remember(machineId, target, session, {
        workspaceId: target.workspaceId,
        connectorId: machineId,
      })
      const scope = { ...target, plugin: "fixture" }
      expect(
        yield* timers.authorizeBackground(machineId, scope, [session.threadId]),
      ).toEqual([session.threadId])
      expect(
        yield* timers.authorizeBackground(machineId, scope, [
          P.ThreadId.make("unregistered-canonical-thread"),
        ]),
      ).toEqual([])
      expect(
        yield* timers
          .authorizeBackground(machineId, { ...scope, actorId: "intruder" }, [])
          .pipe(
            Effect.match({
              onFailure: (error) => error.reason,
              onSuccess: () => "UnexpectedSuccess",
            }),
          ),
      ).toBe("Forbidden")
      expect(
        yield* timers
          .authorizeBackground(
            machineId,
            { ...scope, plugin: "unapproved" },
            [],
          )
          .pipe(
            Effect.match({
              onFailure: (error) => error.reason,
              onSuccess: () => "UnexpectedSuccess",
            }),
          ),
      ).toBe("Forbidden")
      const reset = yield* sessions.reset({
        sessionId: session.sessionId,
        operationId: P.OperationId.make("authority-reset"),
        successorId: P.SessionId.make("authority-successor"),
        expectedRevision: session.revision,
      })
      expect(
        (yield* (yield* D1ExecutionStore).snapshotState(reset.sessionId)).reset,
      ).toEqual({
        previousSessionId: session.sessionId,
        operationId: "authority-reset",
      })
      const resolved = yield* timers.resolveCanonical(
        machineId,
        session.threadId,
        { plugin: "fixture", mention: null },
      )
      expect(resolved.sessionId).toBe(reset.sessionId)
      const importedSource = {
        ...target,
        connectionId: "discord-imported",
        actorId: "imported-owner",
        threadId: "imported-cron-channel",
      }
      yield* connections.designate(
        {
          workspaceId: target.workspaceId,
          connectorId: machineId,
        },
        { connectionId: importedSource.connectionId },
      )
      yield* Effect.promise(() =>
        drizzle(env.DB)
          .insert(connectionPolicies)
          .values({
            workspaceId: target.workspaceId,
            connectionId: importedSource.connectionId,
            actorIds: JSON.stringify([importedSource.actorId]),
            revision: 1,
          })
          .run(),
      )
      const originalCronSession = yield* sessions.create({
        machineId,
        sessionId: P.SessionId.make("cron-imported-original-uuid"),
        threadId: P.ThreadId.make("cron-imported-original-canonical"),
      })
      yield* remember(machineId, importedSource, originalCronSession, {
        workspaceId: importedSource.workspaceId,
        connectorId: machineId,
      })
      yield* Effect.promise(() =>
        drizzle(env.DB)
          .insert(cronJobs)
          .values({
            workspaceId: target.workspaceId,
            name: "imported-source",
            jobId: "original-id",
            targetMachineId: machineId,
            timezone: "UTC",
            revision: 1,
            enabled: true,
            job: JSON.stringify({
              name: "imported-source",
              id: "original-id",
              at: 1000,
              thread: `discord:${importedSource.threadId}`,
              prompt: "Imported prompt",
              enabled: true,
              notify: false,
              owner: importedSource.actorId,
              failures: 0,
            }),
          })
          .run(),
      )
      const mappedCron = yield* timers.resolveCronTarget(
        machineId,
        {
          workspaceId: target.workspaceId,
          connectionId: target.connectionId,
          actorId: target.actorId,
          plugin: "cron",
        },
        "imported-source#original-id",
        `discord:${importedSource.threadId}`,
      )
      expect(mappedCron.sessionId).toBe(originalCronSession.sessionId)
      expect(mappedCron.threadId).toBe(originalCronSession.threadId)
      expect(mappedCron.target.connectionId).toBe(importedSource.connectionId)
      expect(mappedCron.target.actorId).toBe(importedSource.actorId)
      const original = {
        run: {
          key: "source-timer#original",
          machineId,
          plugin: "fixture",
          thread: session.threadId,
          prompt: "Original prompt",
          label: "Original label",
          mention: null,
        },
        occurrence: { revision: 1, scheduledAt: 1000 },
      }
      const sourceTurn = P.TurnId.make("original-source-uuid")
      yield* sessions.admit({
        sessionId: resolved.sessionId,
        requestKey: P.RequestKey.make(original.run.key),
        turnId: sourceTurn,
        prompt: original.run.prompt,
        payload: timerRequestPayload("original", original),
      })
      const importer = yield* TimerImport
      const command = new Seed({
        operationId: "source-seed",
        ownerMachineId: machineId,
        import: {
          workspaceId: target.workspaceId,
          importId: "source-import",
          sourceDigest: "a".repeat(64),
          planDigest: "b".repeat(64),
        },
        definition: {
          run: { ...original.run, prompt: "Updated future template" },
          at: 1000,
          recurrence: { cron: "* * * * *", timezone: "UTC" },
        },
      })
      expect(
        yield* importer.validateSeed("original", command).pipe(
          Effect.match({
            onFailure: (error) => error.reason,
            onSuccess: () => "UnexpectedSuccess",
          }),
        ),
      ).toBe("OperationConflict")
      yield* importer.validateSeed(
        "original",
        new Seed({ ...command, queued: [original] }),
      )
      const executionStore = yield* D1ExecutionStore
      expect(
        (yield* executionStore.request(P.RequestKey.make(original.run.key)))
          .work.turnId,
      ).toBe(sourceTurn)
      const importedIdentity = {
        workspaceId: target.workspaceId,
        importId: "source-import",
        sourceDigest: "a".repeat(64),
        planDigest: "b".repeat(64),
      }
      const legacy = yield* sessions.create({
        machineId,
        sessionId: P.SessionId.make("original-source-session-uuid"),
        threadId: P.ThreadId.make("original-source-canonical-thread"),
      })
      yield* Effect.promise(() =>
        env.DB.prepare(
          "INSERT INTO import_gate (id,workspace_id,import_id,source_digest,plan_digest,phase,revision,receipt_id) VALUES (1,?,?,?,?, 'Staging',1,NULL)",
        )
          .bind(
            importedIdentity.workspaceId,
            importedIdentity.importId,
            importedIdentity.sourceDigest,
            importedIdentity.planDigest,
          )
          .run(),
      )
      const restoredTimer = makePoolClients(
        SELF,
        Redacted.make("entities-proof"),
      ).timers(timerId(machineId, "fixture", "original"))
      yield* restoredTimer.seed(new Seed({ ...command, queued: [original] }))
      const restored = yield* restoredTimer.inspect()
      expect(restored.active).toEqual(original)
      expect(restored.queued).toEqual([])
      expect(restored.desired?.run.prompt).toBe("Updated future template")
      const targetImporter = yield* TimerTargetImport
      const importedTarget = {
        machineId,
        plugin: "fixture",
        sourceThread: "old-source-channel",
        target: { ...target, threadId: "restored-original-channel" },
        session: { sessionId: legacy.sessionId, threadId: legacy.threadId },
      }
      yield* targetImporter.prepare(importedIdentity, importedTarget)
      expect(
        yield* targetImporter
          .apply(importedIdentity, importedTarget)
          .pipe(Effect.exit),
      ).toMatchObject({
        _tag: "Success",
        value: { sessionId: legacy.sessionId, threadId: legacy.threadId },
      })
      expect(
        (yield* timers.resolveCanonical(machineId, legacy.threadId, {
          plugin: "fixture",
          mention: null,
        })).sessionId,
      ).toBe(legacy.sessionId)
      expect(
        (yield* plugin.current(machineId, importedTarget.target))?.sessionId,
      ).toBe(legacy.sessionId)
      expect(
        (yield* sessions.create({
          machineId,
          sessionId: legacy.sessionId,
          threadId: legacy.threadId,
        })).sessionId,
      ).toBe(legacy.sessionId)
      const closed = yield* sessions.get(resolved.sessionId)
      const blocked = [
        sessions
          .create({
            machineId,
            sessionId: P.SessionId.make("gate-blocked-session"),
            threadId: P.ThreadId.make("gate-blocked-thread"),
          })
          .pipe(Effect.asVoid),
        sessions
          .admit({
            sessionId: resolved.sessionId,
            requestKey: P.RequestKey.make("gate-blocked-request"),
            turnId: P.TurnId.make("gate-blocked-turn"),
            prompt: original.run.prompt,
            payload: timerRequestPayload("original", original),
          })
          .pipe(Effect.asVoid),
        (yield* Execution)
          .claim(machineId, {
            incarnationId,
            requestKey: P.RequestKey.make(original.run.key),
            operationId: P.OperationId.make("gate-blocked-claim"),
          })
          .pipe(Effect.asVoid),
      ]
      for (const operation of blocked) {
        expect(
          yield* operation.pipe(
            Effect.match({
              onFailure: (error) => ({
                _tag: error._tag,
                reason: error.reason,
              }),
              onSuccess: () => ({ _tag: "UnexpectedSuccess" }),
            }),
          ),
        ).toEqual({ _tag: "ExecutionStorageError", reason: "Unavailable" })
      }
      expect(yield* sessions.get(resolved.sessionId)).toEqual(closed)
      expect(
        (yield* executionStore.request(P.RequestKey.make(original.run.key)))
          .state,
      ).toBe("Pending")
      expect(
        (yield* sessions.admit({
          sessionId: resolved.sessionId,
          requestKey: P.RequestKey.make(original.run.key),
          turnId: sourceTurn,
          prompt: original.run.prompt,
          payload: timerRequestPayload("original", original),
        })).turnId,
      ).toBe(sourceTurn)
      yield* Effect.promise(() =>
        env.DB.prepare(
          "UPDATE import_gate SET phase = 'Open', receipt_id = ?, revision = revision + 1 WHERE id = 1",
        )
          .bind("c".repeat(64))
          .run(),
      )
      for (const operation of blocked) {
        expect(
          yield* operation.pipe(
            Effect.match({
              onFailure: (error) => error._tag,
              onSuccess: () => "Success",
            }),
          ),
        ).toBe("Success")
      }
      expect(
        (yield* executionStore.request(P.RequestKey.make(original.run.key)))
          .state,
      ).toBe("Claimed")
      yield* machines.revoke(machineId)
      expect(
        yield* timers.authorizeBackground(machineId, scope, []).pipe(
          Effect.match({
            onFailure: (error) => error.reason,
            onSuccess: () => "UnexpectedSuccess",
          }),
        ),
      ).toBe("Forbidden")
    }).pipe(
      Effect.provide(
        Layer.mergeAll(foundation, turns, authority, imports, targets),
      ),
    ),
  )
})
