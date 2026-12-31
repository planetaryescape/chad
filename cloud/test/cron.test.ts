import { env } from "cloudflare:workers"
import { eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Effect, Layer, Redacted, Schema } from "effect"
import { expect, it } from "vitest"
import {
  Authentication,
  AuthenticationError,
  type Principal,
} from "../src/auth/Authentication.ts"
import { credentialsFromRequest } from "../src/auth/Http.ts"
import { makeCronHandler } from "../src/cron/Http.ts"
import * as C from "../src/cron/Model.ts"
import { CronStore, layer as cron } from "../src/cron/Store.ts"
import { layer as assignments } from "../src/entities/CronThreadAssignmentD1.ts"
import { layerD1 } from "../src/execution/D1.ts"
import * as P from "../src/execution/Protocol.ts"
import {
  Execution,
  ExecutionRuntime,
  Machines,
  Sessions,
} from "../src/execution/Services.ts"
import {
  connectionOwners,
  connectionRecords,
  pluginRecords,
} from "../src/persistence/schema.ts"
import { D1Binding } from "../src/storage/D1.ts"

const workspaceId = "cron-workspace"
const a = P.MachineId.make("machine-a")
const b = P.MachineId.make("machine-b")
const ia = P.IncarnationId.make("process-a")
const ib = P.IncarnationId.make("process-b")
const sa = P.SessionId.make("conversation-a")
const sb = P.SessionId.make("conversation-b")
const runtime = Layer.sync(ExecutionRuntime, () => {
  let sequence = 0
  return ExecutionRuntime.of({
    now: Effect.succeed(1700000000000),
    nextAttemptId: Effect.sync(() =>
      P.AttemptId.make(`cron-attempt-${++sequence}`),
    ),
  })
})
const unauthenticated = () =>
  Effect.fail(new AuthenticationError({ reason: "unauthenticated" }))
const authentication = Layer.succeed(Authentication, {
  owner: (credentials) =>
    credentials.bearer !== undefined &&
    Redacted.value(credentials.bearer) === "fixture-owner"
      ? Effect.succeed({ _tag: "Owner" } satisfies Principal)
      : unauthenticated(),
  dashboard: (credentials) =>
    credentials.bearer !== undefined &&
    Redacted.value(credentials.bearer) === "fixture-owner"
      ? Effect.succeed({ _tag: "Owner" } satisfies Principal)
      : unauthenticated(),
  machine: (credentials) =>
    credentials.bearer !== undefined &&
    Redacted.value(credentials.bearer) === "fixture-machine" &&
    (credentials.machineId === a || credentials.machineId === b)
      ? Effect.succeed({
          _tag: "Machine",
          machineId: credentials.machineId,
        } satisfies Principal)
      : unauthenticated(),
})
const layer = Layer.mergeAll(
  cron.pipe(Layer.provide(assignments)),
  layerD1.pipe(Layer.provide(runtime)),
  authentication,
).pipe(Layer.provide(Layer.succeed(D1Binding, env.DB)))
const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    CronStore | Machines | Sessions | Execution | Authentication
  >,
) => Effect.runPromise(effect.pipe(Effect.provide(layer)))
const canonicalThread = Effect.fnUntraced(function* (source: string) {
  const digest = yield* Effect.promise(() =>
    crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(
        JSON.stringify([workspaceId, "discord", source]),
      ),
    ),
  )
  return P.ThreadId.make(
    `chat-thread:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`,
  )
})
const fixture = Effect.gen(function* () {
  const machines = yield* Machines
  const sessions = yield* Sessions
  const execution = yield* Execution
  for (const machineId of [a, b])
    yield* machines.register({
      machineId,
      name: machineId,
      capabilities: ["cron"],
      credentialHash: "fixture-verifier",
    })
  yield* machines.connect(a, {
    machineId: a,
    incarnationId: ia,
    protocolVersion: 1,
  })
  yield* machines.connect(b, {
    machineId: b,
    incarnationId: ib,
    protocolVersion: 1,
  })
  yield* machines.reportCapabilities(a, {
    machineId: a,
    incarnationId: ia,
    capabilities: ["cron"],
  })
  yield* machines.reportCapabilities(b, {
    machineId: b,
    incarnationId: ib,
    capabilities: ["cron"],
  })
  const ta = yield* canonicalThread("source-a")
  const tb = yield* canonicalThread("source-b")
  yield* sessions.create({ sessionId: sa, threadId: ta, machineId: a })
  yield* sessions.create({ sessionId: sb, threadId: tb, machineId: b })
  yield* Effect.promise(() =>
    drizzle(env.DB)
      .insert(connectionOwners)
      .values({
        workspaceId,
        connectionId: "discord",
        connectorId: a,
      })
      .run(),
  )
  for (const { sessionId, threadId, source } of [
    { sessionId: sa, threadId: ta, source: "source-a" },
    { sessionId: sb, threadId: tb, source: "source-b" },
  ]) {
    yield* Effect.promise(() =>
      drizzle(env.DB)
        .insert(connectionRecords)
        .values({
          workspaceId,
          connectionId: "discord",
          shardId: `timer-target/${threadId}`,
          connectorId: a,
          revision: 1,
          resume: JSON.stringify({
            _tag: "Json",
            content: {
              version: 1,
              canonicalThreadId: threadId,
              baseSessionId: sessionId,
              target: {
                workspaceId,
                connectionId: "discord",
                threadId: source,
                actorId: "owner",
              },
            },
          }),
        })
        .run(),
    )
  }
  const activate = Effect.fnUntraced(function* (
    machineId: P.MachineId,
    incarnationId: P.IncarnationId,
    sessionId: P.SessionId,
  ) {
    const requestKey = P.RequestKey.make(`tool-${machineId}`)
    yield* sessions.admit({
      sessionId,
      requestKey,
      turnId: P.TurnId.make(`turn-${machineId}`),
      payload: {
        _tag: "Message",
        source: "owner-fixture",
        text: "Manage shared cron",
      },
    })
    const result = yield* execution.claim(machineId, {
      requestKey,
      incarnationId,
      operationId: P.OperationId.make(`claim-${machineId}`),
    })
    if (result._tag !== "Granted")
      throw new Error("Expected active fixture execution")
    return result.execution
  })
  const ea = yield* activate(a, ia, sa)
  const eb = yield* activate(b, ib, sb)
  const aa = C.Actor.make({ _tag: "Interactive", machineId: a, execution: ea })
  const ab = C.Actor.make({ _tag: "Interactive", machineId: b, execution: eb })
  return { machines, sessions, execution, ea, eb, aa, ab, ta, tb }
})
const job = (thread: string, id: string): C.Job => ({
  name: "nightly",
  id,
  prompt: "Fixture scheduled prompt",
  cron: "0 9 * * *",
  thread,
  enabled: true,
  notify: false,
  failures: 0,
})
const save = (value: C.Job, targetMachineId: P.MachineId) => ({
  workspaceId,
  name: value.name,
  expectedRevision: 0,
  targetMachineId,
  timezone: "UTC",
  job: value,
})

it("keeps one workspace job under competing machine creation and never lends an offline target's authority to another machine", () =>
  run(
    Effect.gen(function* () {
      const state = yield* fixture
      const store = yield* CronStore
      const results = yield* Effect.all(
        [
          store
            .save(state.aa, save(job("discord:source-a", "job-a"), a))
            .pipe(Effect.result),
          store
            .save(state.ab, save(job("discord:source-b", "job-b"), b))
            .pipe(Effect.result),
        ],
        { concurrency: 2 },
      )
      expect(
        results.filter((result) => result._tag === "Success"),
      ).toHaveLength(1)
      expect(
        results.filter((result) => result._tag === "Failure"),
      ).toHaveLength(1)
      const record = yield* store.get({ workspaceId, name: "nightly" })
      if (record === null || record.job === null)
        throw new Error("Expected shared job")
      const other = record.targetMachineId === a ? b : a
      const otherActor = record.targetMachineId === a ? state.ab : state.aa
      yield* state.machines.contactLost({
        machineId: record.targetMachineId,
        incarnationId: record.targetMachineId === a ? ia : ib,
      })
      expect(
        (yield* store.get({ workspaceId, name: "nightly" }))?.targetMachineId,
      ).toBe(record.targetMachineId)
      expect(
        yield* store.canRun({
          workspaceId,
          name: "nightly",
          jobId: record.job.id,
          targetMachineId: other,
        }),
      ).toBe(false)
      expect(
        (yield* store
          .remove(otherActor, {
            workspaceId,
            name: "nightly",
            expectedRevision: record.revision,
          })
          .pipe(Effect.flip)).reason,
      ).toBe("forbidden")
      expect(
        (yield* store
          .save(otherActor, {
            ...save(record.job, record.targetMachineId),
            expectedRevision: record.revision,
          })
          .pipe(Effect.flip)).reason,
      ).toBe("forbidden")
      expect(
        (yield* store
          .retarget(otherActor, {
            workspaceId,
            name: "nightly",
            expectedRevision: record.revision,
            targetMachineId: other,
          })
          .pipe(Effect.flip)).reason,
      ).toBe("forbidden")

      const authorize = Effect.fnUntraced(function* (request: Request) {
        const auth = yield* Authentication
        const credentials = yield* credentialsFromRequest(request)
        if (credentials.machineId === undefined)
          return yield* auth.owner(credentials)
        const principal = yield* auth.machine(credentials)
        if (principal._tag !== "Machine")
          return yield* new AuthenticationError({ reason: "forbidden" })
        const raw: unknown = JSON.parse(
          request.headers.get("x-chad-execution") ?? "null",
        )
        const reference = yield* Schema.decodeUnknownEffect(P.ExecutionRef)(
          raw,
        ).pipe(
          Effect.mapError(
            () => new AuthenticationError({ reason: "forbidden" }),
          ),
        )
        const attempt = yield* state.execution
          .getAttempt(P.MachineId.make(principal.machineId), reference)
          .pipe(
            Effect.mapError(
              () => new AuthenticationError({ reason: "forbidden" }),
            ),
          )
        if (attempt.state !== "Running")
          return yield* new AuthenticationError({ reason: "forbidden" })
        return principal
      })
      const handle = yield* makeCronHandler(authorize)
      const send = Effect.fnUntraced(function* (
        operation: string,
        value: unknown,
        background: boolean,
      ) {
        const response = yield* handle(
          new Request(`https://chad.example/api/cron/${operation}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: "Bearer fixture-machine",
              "x-chad-machine-id": other,
              ...(background
                ? {
                    "x-chad-timer-scope": JSON.stringify({
                      workspaceId,
                      connectionId: "discord",
                      actorId: "owner",
                      plugin: "cron",
                    }),
                  }
                : {
                    "x-chad-execution": JSON.stringify(
                      other === a ? state.ea : state.eb,
                    ),
                  }),
            },
            body: JSON.stringify(value),
          }),
        )
        if (response === undefined)
          throw new Error("Expected cron HTTP response")
        const body: unknown = yield* Effect.promise(() => response.json())
        return { status: response.status, body }
      })
      expect(
        (yield* send("list", { workspaceId, limit: 50 }, true)).body,
      ).toEqual({ items: [], next: null })
      expect(
        (yield* send("get", { workspaceId, name: "nightly" }, true)).status,
      ).toBe(403)
      expect(
        (yield* send(
          "assigned",
          { workspaceId, name: "nightly", jobId: record.job.id },
          true,
        )).body,
      ).toBe(false)
      const global = yield* send("list", { workspaceId, limit: 50 }, false)
      expect(global.status).toBe(200)
      expect(global.body).toEqual({ items: [record], next: null })
      expect(
        (yield* send(
          "retarget",
          {
            workspaceId,
            name: "nightly",
            targetMachineId: other,
            expectedRevision: record.revision,
          },
          false,
        )).status,
      ).toBe(403)
      const clones = yield* Effect.promise(() =>
        drizzle(env.DB)
          .select()
          .from(pluginRecords)
          .where(eq(pluginRecords.plugin, "cron")),
      )
      expect(clones).toEqual([])
    }),
  ))

it("requires explicit conversation reassignment and refuses retarget while the job has pending or active work", () =>
  run(
    Effect.gen(function* () {
      const state = yield* fixture
      const store = yield* CronStore
      const owner = C.Actor.make({ _tag: "Owner" })
      const source = {
        ...job("discord:source-a", "job-with#immutable-id"),
        enabled: false,
      }
      const announcement = {
        eventId: "pause-turn",
        thread: source.thread,
        text: "Paused nightly.",
      }
      const announcements = [announcement]
      const pending = yield* store.save(
        owner,
        save({ ...source, announcements }, a),
      )
      // Older callers can edit configuration without knowing about pending handoffs.
      const edited = yield* store.save(owner, {
        ...save({ ...source, prompt: "owner edit" }, a),
        expectedRevision: pending.revision,
      })
      expect(edited.job?.announcements).toEqual(announcements)
      expect(edited.job?.prompt).toBe("owner edit")
      expect(
        (yield* store
          .remove(owner, {
            workspaceId,
            name: source.name,
            expectedRevision: edited.revision,
          })
          .pipe(Effect.flip)).reason,
      ).toBe("busy")
      expect(
        (yield* store
          .retarget(owner, {
            workspaceId,
            name: source.name,
            expectedRevision: edited.revision,
            targetMachineId: b,
          })
          .pipe(Effect.flip)).reason,
      ).toBe("busy")
      expect(
        (yield* store
          .save(owner, {
            ...save(
              {
                ...source,
                announcements: [
                  { ...announcement, thread: "discord:source-b" },
                ],
              },
              a,
            ),
            expectedRevision: edited.revision,
          })
          .pipe(Effect.flip)).reason,
      ).toBe("conflict")
      // Background acceptance clearing is mutable bookkeeping, not a config change.
      const cleared = yield* store.save(
        { _tag: "Background", machineId: a },
        {
          ...save({ ...source, prompt: "owner edit", announcements: [] }, a),
          expectedRevision: edited.revision,
        },
      )
      expect(cleared.job?.announcements).toEqual([])
      expect(
        (yield* store
          .remove(owner, {
            workspaceId,
            name: source.name,
            expectedRevision: edited.revision,
          })
          .pipe(Effect.flip)).reason,
      ).toBe("conflict")
      const created = yield* store.save(owner, {
        ...save(source, a),
        expectedRevision: cleared.revision,
      })
      expect(
        (yield* store
          .retarget(owner, {
            workspaceId,
            name: source.name,
            expectedRevision: created.revision,
            targetMachineId: b,
          })
          .pipe(Effect.flip)).reason,
      ).toBe("session_assignment_required")
      expect(
        (yield* store.get({ workspaceId, name: source.name }))?.targetMachineId,
      ).toBe(a)
      yield* state.execution.complete(a, {
        execution: state.ea,
        operationId: P.OperationId.make("finish-tools-a"),
        outcome: { _tag: "Succeeded", result: null },
        checkpoint: { firstSequence: 0, events: [] },
      })
      const requestKey = P.RequestKey.make("pending-cron-run")
      yield* state.sessions.admit({
        sessionId: sa,
        requestKey,
        turnId: P.TurnId.make("pending-cron-turn"),
        payload: {
          _tag: "Plugin",
          plugin: "cron",
          input: {
            name: `${source.name}#${source.id}`,
            label: source.name,
            key: requestKey,
            thread: state.ta,
            prompt: source.prompt,
            mention: null,
          },
        },
      })
      const conversation = yield* state.sessions.get(sa)
      expect(
        (yield* state.sessions
          .reassign({
            sessionId: sa,
            machineId: b,
            expectedRevision: conversation.revision,
          })
          .pipe(Effect.flip)).reason,
      ).toBe("UnresolvedAttempt")
      expect(
        (yield* store
          .retarget(owner, {
            workspaceId,
            name: source.name,
            expectedRevision: created.revision,
            targetMachineId: b,
          })
          .pipe(Effect.flip)).reason,
      ).toBe("session_assignment_required")
      yield* state.sessions.cancelPending(requestKey)
      const idle = yield* state.sessions.get(sa)
      yield* state.sessions.reassign({
        sessionId: sa,
        machineId: b,
        expectedRevision: idle.revision,
      })
      const moved = yield* store.retarget(owner, {
        workspaceId,
        name: source.name,
        expectedRevision: created.revision,
        targetMachineId: b,
      })
      expect(moved.targetMachineId).toBe(b)
      expect(moved.job).toEqual({ ...source, announcements: [] })
      const preserved = yield* state.sessions.get(sa)
      expect(preserved.sessionId).toBe(conversation.sessionId)
      expect(preserved.threadId).toBe(conversation.threadId)
      expect(preserved.machineId).toBe(b)
      expect(
        yield* store.canRun({
          workspaceId,
          name: source.name,
          jobId: source.id,
          targetMachineId: a,
        }),
      ).toBe(false)
      expect(
        yield* store.canRun({
          workspaceId,
          name: source.name,
          jobId: source.id,
          targetMachineId: b,
        }),
      ).toBe(true)
      const activeKey = P.RequestKey.make("active-cron-run")
      yield* state.sessions.admit({
        sessionId: sa,
        requestKey: activeKey,
        turnId: P.TurnId.make("active-cron-turn"),
        payload: {
          _tag: "Plugin",
          plugin: "cron",
          input: {
            name: `${source.name}#${source.id}`,
            label: source.name,
            key: activeKey,
            thread: state.ta,
            prompt: source.prompt,
            mention: null,
          },
        },
      })
      const active = yield* state.execution.claim(b, {
        requestKey: activeKey,
        incarnationId: ib,
        operationId: P.OperationId.make("claim-cron-b"),
      })
      expect(active._tag).toBe("Granted")
      const busy = yield* state.sessions.get(sa)
      expect(
        (yield* state.sessions
          .reassign({
            sessionId: sa,
            machineId: a,
            expectedRevision: busy.revision,
          })
          .pipe(Effect.flip)).reason,
      ).toBe("UnresolvedAttempt")
      expect(
        (yield* store
          .retarget(owner, {
            workspaceId,
            name: source.name,
            expectedRevision: moved.revision,
            targetMachineId: a,
          })
          .pipe(Effect.flip)).reason,
      ).toBe("session_assignment_required")
      expect(
        (yield* store.get({ workspaceId, name: source.name }))?.targetMachineId,
      ).toBe(b)
    }),
  ))
