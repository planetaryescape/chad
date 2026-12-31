import { createServer } from "node:http"
import {
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Redacted,
  Schema,
} from "effect"
import { FetchHttpClient } from "effect/http"
import { KeyValueStore } from "effect/persistence"
import { ChatThread } from "effect/chat"
import { expect, onTestFinished, test } from "vitest"
import { Notice } from "../../src/cloud-connectors/Notice.ts"
import * as Notices from "../../src/executor/Notices.ts"
import * as PluginKV from "../../src/executor/PluginKV.ts"
import * as Timers from "../../src/executor/Timers.ts"
import * as PluginTurns from "../../src/executor/PluginTurns.ts"
import * as ResetControl from "../../src/executor/ResetControl.ts"
import * as MachineContext from "../../src/executor/MachineContext.ts"
import * as WireClient from "../../src/executor/WireClient.ts"
import * as W from "../../src/executor/Wire.ts"
import { Machine } from "../../src/executor/Machine.ts"
import { CurrentSession, type Session } from "../../src/Session.ts"
import * as P from "../../src/executor/Protocol.ts"
import type { Config } from "../../src/executor/Config.ts"

const fixture = async (
  route: (
    path: string,
    body: unknown,
  ) => { readonly status?: number; readonly body: unknown } | undefined,
) => {
  const requests: Array<{ readonly path: string; readonly body: unknown }> = []
  const failures: Array<unknown> = []
  const server = createServer(async (request, response) => {
    try {
      expect(request.method).toBe("POST")
      expect(request.headers.authorization).toBe("Bearer fixture-machine-token")
      expect(request.headers["x-chad-machine-id"]).toBe("machine")
      const chunks: Array<Buffer> = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const body = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown))(
        Buffer.concat(chunks).toString(),
      )
      const path = request.url ?? ""
      requests.push({ path, body })
      if (path.startsWith("/api/timers/")) {
        const header = request.headers["x-chad-execution"]
        expect(typeof header).toBe("string")
        if (typeof header !== "string") throw new Error("missing execution")
        const active = Schema.decodeSync(Schema.fromJsonString(P.ExecutionRef))(
          header,
        )
        expect(active.turnId).toBe("turn")
      }
      const result = route(path, body)
      if (result === undefined) {
        response.destroy()
        return
      }
      response.writeHead(result.status ?? 200, {
        "content-type": "application/json",
      })
      response.end(JSON.stringify(result.body))
    } catch (error) {
      failures.push(error)
      response.writeHead(500, { "content-type": "application/json" })
      response.end("{}")
    }
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  )
  onTestFinished(() => {
    if (failures.length > 0) throw failures[0]
  })
  const address = server.address()
  if (address === null || typeof address === "string")
    throw new Error("no fixture address")
  const config: Config = {
    url: `http://127.0.0.1:${address.port}`,
    machineId: "machine",
    token: Redacted.make("fixture-machine-token"),
  }
  return { config, requests }
}

test("machine discovery validates identity and ordered pages before replacing native plugin owners", async () => {
  let wrongMachine = false
  let repeat = false
  const cloud = await fixture((_path, raw) => {
    const input = Schema.decodeUnknownSync(
      Schema.Struct({
        workspaceId: Schema.String,
        after: Schema.optionalKey(Schema.String),
        limit: Schema.Int,
      }),
    )(raw)
    expect(input.workspaceId).toBe("workspace")
    const connectionId = input.after === undefined || repeat ? "alpha" : "omega"
    return {
      body: {
        workspaceId: "workspace",
        machineId: wrongMachine ? "foreign" : "machine",
        items: [
          {
            connectionId,
            platform: "discord",
            actorIds: ["owner"],
            policyRevision: 1,
            ownershipGeneration: 2,
            canExecute: true,
            canProduce: false,
          },
        ],
        next: input.after === undefined ? "alpha" : null,
      },
    }
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      const metadata = yield* MachineContext.make(cloud.config, "workspace")
      expect(
        metadata.connections().map(({ connectionId }) => connectionId),
      ).toEqual(["alpha", "omega"])
      expect(yield* metadata.refresh()).toBe(false)
      wrongMachine = true
      expect(yield* metadata.refresh().pipe(Effect.flip)).toMatchObject({
        reason: "InvalidResponse",
      })
      expect(metadata.connections()).toEqual([])
      wrongMachine = false
      repeat = true
      expect(yield* metadata.refresh().pipe(Effect.flip)).toMatchObject({
        reason: "InvalidResponse",
      })
      expect(metadata.connections()).toEqual([])
      repeat = false
      expect(yield* metadata.refresh()).toBe(true)
      expect(metadata.connections()).toHaveLength(2)
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  )
})

test("reset transport retains the current machine incarnation, rejects a foreign assignment, and rejects claim flags on a read-only peek", async () => {
  const identity = { machineId: "machine", incarnationId: "incarnation" }
  const marker = {
    previousSessionId: "old-session",
    operationId: "reset-operation",
  }
  let wrongMachine = true
  let invalidPeek = false
  const cloud = await fixture((path, body) => {
    if (path === "/api/execution/resets/list") {
      const input = Schema.decodeUnknownSync(W.ResetListInput)(body)
      expect(input).toEqual({ identity, limit: 20 })
      return {
        body: {
          items: [
            {
              session: {
                sessionId: "new-session",
                threadId: "thread",
                machineId: wrongMachine ? "foreign" : "machine",
                revision: 1,
                ended: false,
                successorId: null,
              },
              reset: marker,
              target: null,
              kind: null,
            },
          ],
          next: null,
        },
      }
    }
    const input = Schema.decodeUnknownSync(W.ResetInput)(body)
    expect(input).toEqual({
      identity,
      sessionId: "new-session",
      operationId: marker.operationId,
    })
    expect(body).not.toHaveProperty("actorId")
    expect(body).not.toHaveProperty("workspaceId")
    const claimed = path.endsWith("/claim") || invalidPeek
    return {
      body: {
        claimed,
        next: null,
        entries: [{ ...marker, sessionId: "new-session", claimed }],
      },
    }
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* ResetControl.client
      expect(yield* Effect.result(client.list())).toMatchObject({
        _tag: "Failure",
        failure: { reason: "WrongExecution" },
      })
      wrongMachine = false
      expect((yield* client.list()).items[0]?.session.machineId).toBe(
        identity.machineId,
      )
      const input = {
        sessionId: "new-session",
        operationId: marker.operationId,
      }
      expect((yield* client.peek(input)).claimed).toBe(false)
      invalidPeek = true
      expect(yield* Effect.result(client.peek(input))).toMatchObject({
        _tag: "Failure",
        failure: { reason: "InvalidResponse" },
      })
      expect((yield* client.claim(input)).claimed).toBe(true)
    }).pipe(
      Effect.provide([
        WireClient.layer(cloud.config).pipe(
          Layer.provide(FetchHttpClient.layer),
        ),
        Layer.succeed(Machine, {
          identity,
          previousIncarnationId: null,
          predecessor: "LockAcquired",
        }),
      ]),
    ),
  )
})

test("reset discovery leaves unknown thread kinds unclaimed and continues to known resets", async () => {
  const items = [null, "direct" as const].map((kind, index) =>
    W.ResetItem.make({
      session: {
        sessionId: `session-${index}`,
        machineId: "machine",
        threadId: `canonical-${index}`,
        revision: 1,
        ended: false,
        successorId: null,
      },
      reset: {
        previousSessionId: `old-${index}`,
        operationId: `reset-${index}`,
      },
      kind,
      target: {
        workspaceId: "workspace",
        connectionId: "discord",
        threadId: `thread-${index}`,
        actorId: "owner",
      },
    }),
  )
  const inspected: string[] = []
  const reset: string[] = []
  await Effect.runPromise(
    ResetControl.make({
      client: {
        list: () => Effect.succeed({ items, next: null }),
        peek: () => Effect.die("Inspection owns the peek"),
        claim: () => Effect.die("Reset owns the claim"),
      },
      inspect: (head) =>
        Effect.sync(() => {
          inspected.push(head.sessionId)
          return true
        }),
      resolve: (item) =>
        Effect.sync(() => {
          expect(item.kind).toBe("direct")
          if (item.target === null) throw new Error("Missing reset target")
          return {
            session: {
              id: item.session.sessionId,
              thread: { platform: "discord", id: item.target.threadId },
              kind: "direct" as const,
              directory: "unused",
            },
            source: {
              connection: "discord",
              platform: "discord",
              threadId: item.target.threadId,
              actorId: "owner",
            },
          }
        }),
      reset: (session) =>
        Effect.sync(() => {
          reset.push(session.id)
        }),
    }).pass(),
  )
  expect(inspected).toEqual(["session-0", "session-1"])
  expect(reset).toEqual(["session-1"])
})

test("cloud notice delivery never reposts after a lost acknowledgement or an inherited reservation", async () => {
  let notice: typeof Notice.Type | undefined
  let loseAck = true
  let posts = 0
  const connections = ["discord"]
  let postGate: Effect.Effect<void> = Effect.void
  const cloud = await fixture((path, raw) => {
    if (path.endsWith("/list")) {
      const { phase } = Schema.decodeUnknownSync(
        Schema.Struct({ phase: Schema.String }),
      )(raw)
      return {
        body: {
          items: notice?.delivery._tag === phase ? [notice] : [],
          next: null,
        },
      }
    }
    if (path.endsWith("/record-intent")) {
      const input = Schema.decodeUnknownSync(
        Schema.Struct({
          key: Schema.String,
          text: Schema.String,
          target: Notice.fields.target,
          scope: Notice.fields.scope,
        }),
      )(raw)
      notice = {
        ...input,
        revision: 1,
        generation: 1,
        holds: true,
        recordedAt: 1,
        lastSentAt: null,
        attempts: 0,
        delivery: { _tag: "Pending" },
      }
      return { body: notice }
    }
    if (notice === undefined) throw new Error("notice was not recorded")
    if (path.endsWith("/reserve")) {
      const { reservationId } = Schema.decodeUnknownSync(
        Schema.Struct({ reservationId: Schema.String }),
      )(raw)
      notice = {
        ...notice,
        revision: 2,
        attempts: 1,
        delivery: {
          _tag: "Reserved",
          reservationId,
          target: notice.target,
          text: notice.text,
        },
      }
      return { body: { _tag: "Granted", notice, dispatch: notice.delivery } }
    }
    if (path.endsWith("/acknowledge")) {
      const { result } = Schema.decodeUnknownSync(
        Schema.Struct({
          result: Schema.Literals(["Delivered", "Unknown"]),
        }),
      )(raw)
      if (
        notice.delivery._tag === "Observed" &&
        notice.delivery.result === result
      )
        return { body: notice }
      if (notice.delivery._tag !== "Reserved")
        throw new Error("reservation was lost")
      notice = {
        ...notice,
        revision: notice.revision + 1,
        delivery: {
          ...notice.delivery,
          _tag: "Observed",
          result,
          evidence: null,
        },
      }
      if (loseAck) {
        loseAck = false
        return undefined
      }
      return { body: notice }
    }
    throw new Error(`unexpected fixture path ${path}`)
  })
  const run = Effect.gen(function* () {
    const remote = yield* Notices.make({
      config: cloud.config,
      workspaceId: "workspace",
      connections: () => connections,
      destination: { connection: "discord", thread: '["discord","thread"]' },
      dispatch: {
        post: (_destination, _direct, text) =>
          Effect.sync(() => {
            expect(text).not.toContain("fixture-machine-token")
            expect(text).not.toContain("submitted-secret")
            posts++
          }).pipe(Effect.andThen(Effect.suspend(() => postGate))),
        direct: () => Effect.succeed(true),
      },
      redact: (text) => text.replaceAll("submitted-secret", "[redacted]"),
    })
    yield* remote.service.raise({
      key: "condition",
      text: "one notice fixture-machine-token submitted-secret",
    })
    yield* remote.flush()
    expect(posts).toBe(1)
    expect(notice?.delivery).toMatchObject({
      _tag: "Observed",
      result: "Delivered",
    })
    if (notice?.delivery._tag !== "Observed") {
      throw new Error("acknowledgement was not persisted")
    }
    const posting = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    postGate = Effect.andThen(
      Deferred.succeed(posting, undefined),
      Deferred.await(release),
    )
    loseAck = true
    const sending = yield* remote
      .send(
        { connection: "discord", thread: "discord:other-thread" },
        { key: "turn-answer/test/0", text: "answer submitted-secret" },
      )
      .pipe(Effect.forkScoped)
    yield* Deferred.await(posting)
    const flushing = yield* remote.flush().pipe(Effect.forkScoped)
    yield* Effect.yieldNow
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(sending)
    yield* Fiber.join(flushing)
    expect(posts).toBe(2)
    expect(notice).toMatchObject({
      target: { threadId: "discord:other-thread" },
      delivery: { _tag: "Observed", result: "Delivered" },
    })
    notice = {
      ...notice,
      revision: 4,
      delivery: {
        _tag: "Reserved",
        reservationId: "predecessor-reservation",
        target: notice.target,
        text: notice.text,
      },
    }
    const inherited = yield* Notices.make({
      config: cloud.config,
      workspaceId: "workspace",
      connections: () => connections,
      destination: undefined,
      dispatch: {
        post: () =>
          Effect.sync(() => {
            posts++
          }),
        direct: () => Effect.succeed(true),
      },
    })
    yield* inherited.flush()
    expect(posts).toBe(2)
    expect(notice?.delivery).toMatchObject({
      _tag: "Reserved",
      reservationId: "predecessor-reservation",
    })
    const producer = yield* Notices.make({
      config: cloud.config,
      workspaceId: "workspace",
      connections: () => connections,
      destination: undefined,
    })
    const before = cloud.requests.length
    yield* producer.send(
      { connection: "discord", thread: "discord:other-thread" },
      { key: "executor-only-answer", text: "Queued for independent delivery" },
    )
    yield* producer.flush()
    expect(
      cloud.requests
        .slice(before)
        .filter(
          ({ path }) =>
            path.endsWith("/reserve") || path.endsWith("/acknowledge"),
        ),
    ).toEqual([])
    expect(posts).toBe(2)
    expect(notice).toMatchObject({
      key: "executor-only-answer",
      target: { direct: null },
      delivery: { _tag: "Pending" },
    })
    expect(JSON.stringify(cloud.requests)).not.toContain(
      "fixture-machine-token",
    )
    expect(JSON.stringify(cloud.requests)).not.toContain("submitted-secret")
  })
  await Effect.runPromise(
    run.pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)),
  )
})

test("remote plugin bytes survive CAS storage and timers use explicit canonical addresses with active execution authority", async () => {
  const records = new Map<string, unknown>()
  const provenance = {
    sourceStore: "machine-plugin",
    sourceKey: "bytes",
    sourceVersion: "1",
    importId: null,
  }
  const cloud = await fixture((path, raw) => {
    if (path.includes("/plugins/")) {
      const input = Schema.decodeUnknownSync(
        Schema.Struct({
          scope: Schema.TaggedStruct("Machine", {
            workspaceId: Schema.String,
            machineId: Schema.String,
          }),
          plugin: Schema.String,
          key: Schema.String,
          expectedRevision: Schema.optionalKey(Schema.Int),
          value: Schema.optionalKey(Schema.Json),
        }),
      )(raw)
      expect(input.scope).toEqual({
        _tag: "Machine",
        workspaceId: "workspace",
        machineId: "machine",
      })
      expect(input.plugin).toBe("custom")
      if (path.endsWith("/get")) return { body: records.get(input.key) ?? null }
      const record = {
        key: input.key,
        revision: (input.expectedRevision ?? 0) + 1,
        value: input.value,
        provenance,
      }
      records.set(input.key, record)
      return { body: record }
    }
    if (path.endsWith("/inspect"))
      return { status: 404, body: { error: { reason: "NotFound" } } }
    if (path.endsWith("/save")) {
      const { timerId, command } = Schema.decodeUnknownSync(
        Schema.Struct({
          timerId: Schema.String,
          command: Schema.Struct({
            definition: Schema.Struct({
              run: Schema.Struct({ thread: Schema.String }),
            }),
          }),
        }),
      )(raw)
      expect(timerId).toBe("machine/custom/daily")
      expect(command.definition.run.thread).toBe(
        "chat-thread:canonical-fixture",
      )
      return { body: 1 }
    }
    throw new Error(`unexpected fixture path ${path}`)
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* KeyValueStore.KeyValueStore
      const original = new Uint8Array([0, 255, 128, 42])
      yield* store.set("bytes", original)
      expect(yield* store.getUint8Array("bytes")).toEqual(original)
      let checks = 0
      const timers = yield* Timers.make(
        cloud.config,
        Effect.succeed({
          execution: {
            sessionId: "session",
            requestKey: "request",
            turnId: "turn",
            attemptId: "attempt",
            machine: { machineId: "machine", incarnationId: "process" },
          },
          authority: {
            beforeAction: Effect.sync(() => {
              checks++
            }),
            checkpoint: () => Effect.void,
            controls: Effect.succeed({ controls: [], next: null }),
            acknowledge: () => Effect.void,
          },
        }),
        "custom",
        {
          encode: () => Effect.succeed("chat-thread:canonical-fixture"),
          decode: () => Effect.succeed(ChatThread.make("discord", "thread")),
        },
      )
      yield* timers.schedule({
        name: "daily",
        cron: "0 9 * * *",
        timezone: "UTC",
        thread: ChatThread.make("discord", "thread"),
        prompt: "morning",
        label: "daily",
      })
      expect(checks).toBe(2)
    }).pipe(
      Effect.provide(
        PluginKV.layer(cloud.config, "workspace", "custom").pipe(
          Layer.provideMerge(FetchHttpClient.layer),
        ),
      ),
      Effect.scoped,
    ),
  )
})

test("plugin turns retry one operation after an uncertain admission, wait for its result, and reject self-waiting without admitting more work", async () => {
  let admissions = 0
  let polls = 0
  let operationId: string | undefined
  const cloud = await fixture((path, raw) => {
    if (path.endsWith("/resolve")) {
      const input = Schema.decodeUnknownSync(PluginTurns.Address)(raw)
      expect(input.threadId).toBe("original-thread")
      return {
        body: {
          sessionId: "session",
          threadId: "chat-thread:canonical",
          machineId: "machine",
          revision: 1,
          ended: false,
          successorId: null,
        },
      }
    }
    if (path.endsWith("/admit")) {
      const input = Schema.decodeUnknownSync(PluginTurns.Admission)(raw)
      admissions++
      operationId ??= input.operationId
      expect(input.operationId).toBe(operationId)
      if (admissions === 1) return undefined
      return {
        body: {
          sessionId: "session",
          requestKey: "request",
          turnId: "logical-turn",
          payload: {
            _tag: "Plugin",
            plugin: "custom",
            input: { label: "background" },
          },
          createdAt: 1,
        },
      }
    }
    if (path.endsWith("/outcome")) {
      const input = Schema.decodeUnknownSync(PluginTurns.Operation)(raw)
      expect(input.operationId).toBe(operationId)
      polls++
      if (polls === 1) return { body: { state: "Running", outcome: null } }
      return {
        body: {
          state: "Finished",
          outcome: {
            _tag: "Succeeded",
            result: { summary: "completed original operation" },
          },
        },
      }
    }
    throw new Error(`unexpected fixture path ${path}`)
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      const port = yield* PluginTurns.make(cloud.config, {
        workspaceId: "workspace",
        plugin: "custom",
        address: () =>
          Effect.succeed({
            connectionId: "discord",
            threadId: "original-thread",
            actorId: "owner",
          }),
      })
      const thread = ChatThread.make("discord", "original-thread")
      expect((yield* port.resolve(thread)).threadId).toBe(
        "chat-thread:canonical",
      )
      const input = { thread, prompt: "background prompt", label: "background" }
      expect(yield* port.start(input)).toEqual({
        _tag: "Answered",
        text: "completed original operation",
      })
      expect(admissions).toBe(2)
      expect(polls).toBe(2)
      const session: Session = {
        id: "session",
        thread,
        kind: "thread",
        directory: "/fixture",
      }
      const current = CurrentSession.of({
        session,
        turn: Effect.succeedSome({
          id: "calling-turn",
          session,
          origin: { _tag: "Plugin", plugin: "custom", label: "calling" },
          prompt: "calling",
          startedAt: yield* DateTime.now,
          resumed: false,
        }),
      })
      const refused = yield* Effect.exit(
        port.start(input).pipe(Effect.provideService(CurrentSession, current)),
      )
      expect(Exit.isFailure(refused)).toBe(true)
      expect(admissions).toBe(2)
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  )
})
