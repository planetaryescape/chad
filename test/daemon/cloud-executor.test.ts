import { createServer } from "node:http"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Agent from "clanka/Agent"
import * as AgentExecutor from "clanka/AgentExecutor"
import {
  Context,
  Deferred,
  Effect,
  Fiber,
  Layer,
  ManagedRuntime,
  Option,
  Redacted,
  Schema,
  Stream,
} from "effect"
import { TestClock } from "effect/testing"
import { LanguageModel, Model, Prompt, Response } from "effect/ai"
import { Chat, ChatMarkdown, ChatThread } from "effect/chat"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { expect, onTestFinished, test } from "vitest"
import * as Client from "../../src/executor/Client.ts"
import * as Executor from "../../src/executor/Executor.ts"
import { CloudState } from "../../src/executor/CloudState.ts"
import * as CloudStateLive from "../../src/executor/CloudState.ts"
import * as Clanka from "../../src/executor/Clanka.ts"
import * as WireClient from "../../src/executor/WireClient.ts"
import { Readiness } from "../../src/executor/Readiness.ts"
import todosPlugin from "../../src/plugins/todos/index.ts"
import sendMessagePlugin from "../../src/plugins/send-message.ts"
import * as Todos from "../../src/plugins/todos/Todos.ts"
import * as Note from "../../src/plugins/todos/Note.ts"
import { runDaemon } from "../../src/daemon/runDaemon.ts"
import { defaults } from "../../src/Timings.ts"
import * as FakeModel from "../support/model.ts"
import * as FakeDiscord from "../support/discord.ts"
import { chad } from "../support/cli.ts"
import { Machine } from "../../src/executor/Machine.ts"
import * as P from "../../src/executor/Protocol.ts"
import * as W from "../../src/executor/Wire.ts"
import * as Operation from "../../src/executor/Operation.ts"
import { Notice } from "../../src/cloud-connectors/Notice.ts"
import * as ChatOperation from "../../src/cloud-connectors/ChatOperation.ts"
import * as ChatDelivery from "../../src/cloud-connectors/ChatDelivery.ts"
import * as Delivery from "../../src/cloud-connectors/Delivery.ts"
import * as Discord from "../../src/daemon/Discord.ts"
import * as HistoryCodec from "../../src/executor/HistoryCodec.ts"
import {
  type Authority,
  TurnExecutor,
} from "../../src/executor/TurnExecutor.ts"

const identity = { machineId: "desktop", incarnationId: "process-1" }
const execution: P.ExecutionRef = {
  sessionId: "session",
  requestKey: "request",
  turnId: "stable-turn",
  attemptId: "attempt-1",
  machine: identity,
}
const usage: P.Usage = {
  inputTokens: 7,
  outputTokens: 2,
  cacheRead: 0,
  cacheWrite: 0,
  contextTokens: 9,
}
const snapshot: P.Snapshot = {
  history: [],
  environment: null,
  system: null,
  prompt: "continue",
  promptHeld: true,
  resumed: true,
  usage,
  committedThrough: 4,
}

const fixture = async (initiallyAvailable = true) => {
  const requests: Array<{ readonly path: string; readonly body: unknown }> = []
  const checkpoints: Array<typeof W.Checkpoint.Type> = []
  const completions: Array<typeof W.Complete.Type> = []
  let claims = 0
  let heartbeatRejected = false
  let completionDrops = 0
  let claimDrops = 0
  let checkpointDrops = 0
  let unresolved = false
  let invalidClaim = false
  let restored = snapshot
  let replacement: P.Snapshot | undefined
  let snapshotRevision = 1
  let paginate = false
  let available = initiallyAvailable
  let idle: (() => void) | undefined
  const waitingForWork = new Promise<void>((resolve) => {
    idle = resolve
  })
  let currentIdentity = identity
  let claimedActive = false
  let snapshotFailures = 0
  let finished: (() => void) | undefined
  const completed = new Promise<void>((resolve) => {
    finished = resolve
  })
  const tasks: Array<Todos.Todo> = []
  const notes: Array<Note.Note> = []
  const notices = new Map<string, typeof Notice.Type>()
  const chatOperations = new Map<string, ChatOperation.Record>()
  let dispatchChat: (() => Promise<void>) | undefined
  const failures: Array<unknown> = []
  const server = createServer(async (request, response) => {
    try {
      const chunks: Array<Buffer> = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const text = Buffer.concat(chunks).toString()
      const body: unknown = text === "" ? null : JSON.parse(text)
      const path = request.url ?? ""
      requests.push({ path, body })
      response.setHeader("content-type", "application/json")
      const connector =
        request.headers.authorization === "Bearer fixture-connector-token" &&
        request.headers["x-chad-machine-id"] === undefined
      if (
        !connector &&
        (request.headers.authorization !== "Bearer fixture-machine-token" ||
          request.headers["x-chad-machine-id"] !== "desktop")
      ) {
        response.writeHead(401).end("{}")
        return
      }
      if (
        connector &&
        !/^\/api\/persistence\/(chat|notices)\/(deliveries|reserve|complete|acknowledge)$/.test(
          path,
        )
      ) {
        response.writeHead(403).end("{}")
        return
      }
      const send = (value: unknown) => response.end(JSON.stringify(value))
      if (path === "/api/connections/machine-context") {
        send({
          workspaceId: "workspace",
          machineId: "desktop",
          items: [
            {
              connectionId: "fixture",
              platform: "discord",
              actorIds: ["700000000000000001"],
              policyRevision: 1,
              ownershipGeneration: 1,
              canExecute: true,
              canProduce: true,
            },
          ],
          next: null,
        })
      } else if (path === "/api/machines/connect") {
        const input = Schema.decodeUnknownSync(W.Connect)(body)
        currentIdentity = {
          machineId: input.machineId,
          incarnationId: input.incarnationId,
        }
        send({ protocolVersion: 1, machine: currentIdentity })
      } else if (
        path === "/api/machines/heartbeat" ||
        path === "/api/machines/capabilities"
      ) {
        if (path === "/api/machines/heartbeat")
          Schema.decodeUnknownSync(W.Identity)(body)
        else Schema.decodeUnknownSync(W.ReportCapabilities)(body)
        if (heartbeatRejected) response.writeHead(503).end("{}")
        else
          send({
            machineId: "desktop",
            incarnationId: currentIdentity.incarnationId,
            name: "fixture",
            capabilities: [],
            readyCapabilities: [],
            revoked: false,
            presence: "Connected",
            lastSeenAt: 1,
            revision: 1,
          })
      } else if (path === "/api/execution/resets/list") {
        const input = Schema.decodeUnknownSync(W.ResetListInput)(body)
        expect(input.identity.machineId).toBe(identity.machineId)
        send({ items: [], next: null })
      } else if (path === "/api/execution/work") {
        Schema.decodeUnknownSync(W.WorkInput)(body)
        send({
          requests: available
            ? [
                {
                  sessionId: "session",
                  requestKey: "request",
                  turnId: "stable-turn",
                  payload: {
                    _tag: "Message",
                    text: "continue",
                    source: "fixture",
                  },
                  createdAt: 1,
                },
              ]
            : [],
          next: null,
        })
        if (!available) idle?.()
      } else if (path === "/api/execution/claim") {
        claims++
        claimedActive = true
        Schema.decodeUnknownSync(W.Claim)(body)
        if (claimDrops-- > 0) response.destroy()
        else {
          send({
            _tag: "Granted",
            execution: invalidClaim
              ? { ...execution, machine: { ...identity, machineId: "other" } }
              : { ...execution, machine: currentIdentity },
            request: {
              sessionId: "session",
              requestKey: "request",
              turnId: "stable-turn",
              payload: { _tag: "Message", text: "continue", source: "fixture" },
              createdAt: 1,
            },
          })
        }
      } else if (path === "/api/execution/checkpoint") {
        const input = Schema.decodeUnknownSync(W.Checkpoint)(body)
        checkpoints.push(input)
        for (const event of input.events) {
          if (event._tag === "History") {
            const mutation = Schema.decodeUnknownSync(
              Schema.Struct({
                _tag: Schema.Literals(["HistoryAppended", "HistoryReplaced"]),
                messages: Schema.Array(Schema.Json),
                environment: Schema.Json,
              }),
            )(event.message)
            restored = {
              ...restored,
              history:
                mutation._tag === "HistoryReplaced"
                  ? mutation.messages
                  : [...restored.history, ...mutation.messages],
              environment: mutation.environment,
            }
          } else if (event._tag === "Context") {
            const system = Schema.decodeUnknownOption(
              Schema.TaggedStruct("System", { system: Schema.String }),
            )(event.update)
            const state = Schema.decodeUnknownOption(
              Schema.TaggedStruct("NativeState", { value: Schema.Json }),
            )(event.update)
            if (Option.isSome(system))
              restored = { ...restored, system: system.value.system }
            else if (Option.isSome(state))
              restored = { ...restored, nativeState: state.value.value }
          }
        }
        if (checkpointDrops-- > 0) response.destroy()
        else {
          send({
            committedThrough: input.firstSequence + input.events.length - 1,
          })
        }
      } else if (path === "/api/execution/complete") {
        const input = Schema.decodeUnknownSync(W.Complete)(body)
        completions.push(input)
        available = false
        claimedActive = false
        finished?.()
        if (completionDrops-- > 0) response.destroy()
        else
          send({
            outcome: input.outcome,
            committedThrough: input.checkpoint.firstSequence - 1,
          })
      } else if (path === "/api/execution/attempts") {
        Schema.decodeUnknownSync(W.AttemptsInput)(body)
        send({
          attempts: claimedActive
            ? [
                {
                  execution: { ...execution, machine: currentIdentity },
                  state: "Running",
                  committedThrough: restored.committedThrough,
                  outcome: null,
                  interruption: null,
                },
              ]
            : [],
          next: null,
        })
      } else if (path === "/api/execution/snapshot") {
        const input = Schema.decodeUnknownSync(W.SnapshotInput)(body)
        if (snapshotFailures-- > 0) {
          response.destroy()
        } else if (input.after !== null && replacement !== undefined) {
          restored = replacement
          replacement = undefined
          snapshotRevision++
          response
            .writeHead(409)
            .end(JSON.stringify({ error: { reason: "RevisionConflict" } }))
        } else {
          const offset = input.after === null ? 0 : input.after + 1
          const history = paginate
            ? restored.history.slice(offset, offset + 1)
            : restored.history
          send({
            ...restored,
            history,
            next:
              offset + history.length < restored.history.length
                ? offset + history.length - 1
                : null,
            revision: snapshotRevision,
          })
        }
      } else if (path === "/api/execution/controls") {
        Schema.decodeUnknownSync(W.ControlsInput)(body)
        send({ controls: [], next: null })
      } else if (path === "/api/persistence/chat/enqueue") {
        const input = Schema.decodeUnknownSync(ChatOperation.Request)(body)
        const record = chatOperations.get(input.id) ?? {
          request: input,
          phase: "Pending",
          revision: 1,
          reservationId: null,
          result: null,
        }
        chatOperations.set(input.id, record)
        await dispatchChat?.()
        send(chatOperations.get(input.id))
      } else if (path === "/api/persistence/chat/get") {
        const input = Schema.decodeUnknownSync(ChatOperation.Get)(body)
        send(chatOperations.get(input.id))
      } else if (path === "/api/persistence/chat/deliveries") {
        const input = Schema.decodeUnknownSync(
          Schema.Struct({
            ...ChatOperation.List.fields,
            owner: Schema.Unknown,
          }),
        )(body)
        send({
          items: [...chatOperations.values()]
            .filter((record) => record.phase === input.phase)
            .slice(0, input.limit),
          next: null,
        })
      } else if (path === "/api/persistence/chat/reserve") {
        const input = Schema.decodeUnknownSync(ChatOperation.Reserve)(body)
        const previous = chatOperations.get(input.id)
        if (previous === undefined) throw new Error("Unknown chat operation")
        const record: ChatOperation.Record = {
          ...previous,
          phase: "Reserved",
          revision: previous.revision + 1,
          reservationId: input.reservationId,
        }
        chatOperations.set(input.id, record)
        send({ _tag: "Granted", record })
      } else if (path === "/api/persistence/chat/complete") {
        const input = Schema.decodeUnknownSync(ChatOperation.Complete)(body)
        const previous = chatOperations.get(input.id)
        if (previous === undefined) throw new Error("Unknown chat operation")
        expect(previous.reservationId).toBe(input.reservationId)
        const record = Schema.decodeSync(ChatOperation.Record)({
          ...previous,
          phase: "Succeeded",
          revision: previous.revision + 1,
          result: input.result,
        })
        chatOperations.set(input.id, record)
        send(record)
      } else if (path === "/api/persistence/notices/record-intent") {
        const input = Schema.decodeUnknownSync(
          Schema.Struct({
            scope: Notice.fields.scope,
            key: Schema.String,
            text: Schema.String,
            target: Notice.fields.target,
          }),
        )(body)
        const notice = Notice.make({
          ...input,
          revision: 1,
          generation: 1,
          holds: true,
          recordedAt: 1,
          lastSentAt: null,
          attempts: 0,
          delivery: { _tag: "Pending" },
        })
        notices.set(notice.key, notice)
        send(notice)
      } else if (path === "/api/persistence/notices/deliveries") {
        send({
          items: [...notices.values()].filter(
            (notice) => notice.delivery._tag === "Pending",
          ),
          next: null,
        })
      } else if (path === "/api/persistence/notices/reserve") {
        const input = Schema.decodeUnknownSync(
          Schema.Struct({
            scope: Notice.fields.scope,
            key: Schema.String,
            reservationId: Schema.String,
          }),
        )(body)
        const previous = notices.get(input.key)
        if (previous === undefined) throw new Error("Unknown notice")
        const recorded = { text: previous.text, target: previous.target }
        const dispatch = { reservationId: input.reservationId, ...recorded }
        const notice = Notice.make({
          ...previous,
          revision: previous.revision + 1,
          attempts: previous.attempts + 1,
          delivery: { _tag: "Reserved", ...dispatch },
        })
        notices.set(notice.key, notice)
        send({
          _tag: "Granted",
          dispatch,
          notice,
        })
      } else if (path === "/api/persistence/notices/acknowledge") {
        const input = Schema.decodeUnknownSync(
          Schema.Struct({
            scope: Notice.fields.scope,
            key: Schema.String,
            reservationId: Schema.String,
            result: Schema.Literals(["Delivered", "Unknown"]),
          }),
        )(body)
        const previous = notices.get(input.key)
        if (previous === undefined) throw new Error("Unknown notice")
        const notice = Notice.make({
          ...previous,
          revision: previous.revision + 1,
          lastSentAt: 1,
          attempts: 1,
          delivery: {
            _tag: "Observed",
            reservationId: input.reservationId,
            text: previous.text,
            target: previous.target,
            result: input.result,
            evidence: null,
          },
        })
        notices.set(notice.key, notice)
        send(notice)
      } else if (path === "/api/persistence/notices/list") {
        send({ items: [], next: null })
      } else if (
        path === "/api/todos/capture" ||
        path === "/api/notes/capture"
      ) {
        const header = request.headers["x-chad-execution"]
        if (typeof header !== "string") {
          response.writeHead(403).end("{}")
          return
        }
        const active = Schema.decodeSync(Schema.fromJsonString(W.Execution))(
          header,
        )
        expect(active.machine).toEqual(currentIdentity)
        if (path === "/api/notes/capture") {
          const input = Schema.decodeUnknownSync(Note.Capture)(body)
          const note: Note.Note = {
            ...input,
            state: "active",
            revision: 1,
            createdAt: 1,
            updatedAt: 1,
          }
          notes.push(note)
          send(note)
          return
        }
        const input = Schema.decodeUnknownSync(Todos.Capture)(body)
        const task: Todos.Todo = {
          ...input,
          sources: input.sources ?? [],
          status: "todo",
          revision: 1,
          createdAt: 1,
          updatedAt: 1,
        }
        tasks.push(task)
        send(task)
      } else {
        response.writeHead(404).end("{}")
      }
    } catch (error) {
      failures.push(error)
      if (!response.headersSent) response.writeHead(500)
      if (!response.destroyed) response.end("{}")
    }
  })
  onTestFinished(() => {
    if (failures.length > 0) throw failures[0]
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  onTestFinished(
    () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections()
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  )
  const address = server.address()
  if (address === null || typeof address === "string") {
    throw new Error("fixture address unavailable")
  }
  const config = {
    url: `http://127.0.0.1:${address.port}`,
    machineId: identity.machineId,
    token: Redacted.make("fixture-machine-token"),
  }
  const client = Client.layer(config).pipe(
    Layer.provide([
      FetchHttpClient.layer,
      Layer.succeed(CloudState, {
        restore: () => Effect.succeed(restored),
        reconcile: (input) =>
          Effect.sync(() => {
            requests.push({ path: "cloud-state/reconcile", body: input })
            return unresolved
              ? ({
                  _tag: "Unresolved",
                  executions: [execution],
                } satisfies P.Reconciled)
              : ({ _tag: "Ready", recovered: [] } satisfies P.Reconciled)
          }),
      }),
    ]),
  )
  const transport = WireClient.layer(config).pipe(
    Layer.provide(FetchHttpClient.layer),
  )
  const liveState = CloudStateLive.layer.pipe(
    Layer.provide([transport, machine]),
  )
  const nativeClient = Client.adapter.pipe(
    Layer.provide([transport, liveState]),
  )
  return {
    requests,
    checkpoints,
    completions,
    client,
    nativeClient,
    config,
    completed,
    tasks,
    notes,
    notices,
    setChatDispatcher: (dispatch: () => Promise<void>) => {
      dispatchChat = dispatch
    },
    holdWork: () => {
      available = false
    },
    offerWork: () => {
      available = true
    },
    waitingForWork,
    failHydration: () => {
      snapshotFailures = 3
    },
    snapshot: () => restored,
    setSnapshot: (next: P.Snapshot) => {
      restored = next
    },
    replaceSnapshotOnConflict: (next: P.Snapshot) => {
      replacement = next
      paginate = true
    },
    claims: () => claims,
    rejectHeartbeat: () => {
      heartbeatRejected = true
    },
    restoreHeartbeat: () => {
      heartbeatRejected = false
    },
    dropCompletions: () => {
      completionDrops = 3
    },
    dropClaimAndCheckpoint: () => {
      claimDrops = 1
      checkpointDrops = 1
    },
    unresolved: () => {
      unresolved = true
    },
    wrongMachine: () => {
      invalidClaim = true
    },
  }
}

const machine = Layer.succeed(Machine, {
  identity,
  previousIncarnationId: "process-0",
  predecessor: "LockAcquired",
}).pipe(Layer.merge(Layer.succeed(Readiness, { current: Effect.succeed([]) })))

test.each(["wake", "recovery poll"])(
  "an idle executor discovers admitted work through %s",
  async (mode) => {
    const cloud = await fixture(false)
    await Effect.runPromise(
      Effect.gen(function* () {
        const ran = yield* Deferred.make<void>()
        let executions = 0
        const turns = Layer.succeed(TurnExecutor, {
          run: Effect.fnUntraced(function* () {
            executions++
            yield* Deferred.succeed(ran, undefined)
            return { _tag: "Answered", summary: "done" } satisfies P.Outcome
          }),
        })
        yield* Effect.gen(function* () {
          const executor = yield* Executor.Executor
          const running = yield* executor.run.pipe(Effect.forkScoped)
          yield* Effect.promise(() => cloud.waitingForWork)
          cloud.offerWork()
          if (mode === "wake") {
            yield* Effect.forEach(
              Array.from({ length: 20 }),
              () => executor.wake,
            )
          } else {
            yield* TestClock.adjust("2 seconds")
          }
          yield* Deferred.await(ran)
          yield* Effect.promise(() => cloud.completed)
          yield* Fiber.interrupt(running)
          expect(executions).toBe(1)
          expect(cloud.claims()).toBe(1)
        }).pipe(
          Effect.provide(
            Executor.layer.pipe(Layer.provide([cloud.client, machine, turns])),
          ),
        )
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    )
  },
)

test("the HTTP executor retains one logical turn and retries uncertain completion without running it twice", async () => {
  const cloud = await fixture()
  cloud.dropCompletions()
  cloud.dropClaimAndCheckpoint()
  const ran: Array<P.ExecutionRef> = []
  const turns = Layer.succeed(TurnExecutor, {
    run: Effect.fnUntraced(function* (
      ref: P.ExecutionRef,
      restored: P.Snapshot,
      authority: Authority,
    ) {
      ran.push(ref)
      expect(restored).toEqual(snapshot)
      yield* authority.beforeAction
      yield* authority.checkpoint({ _tag: "Usage", usage })
      return { _tag: "Answered", summary: "done" } satisfies P.Outcome
    }),
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      const executor = yield* Executor.Executor
      const first = yield* Effect.result(executor.pass)
      expect(first._tag).toBe("Failure")
      yield* executor.pass
      expect(ran).toEqual([execution])
      expect(cloud.claims()).toBe(2)
      const claimRequests = cloud.requests.filter(
        (request) => request.path === "/api/execution/claim",
      )
      expect(claimRequests[0]?.body).toEqual(claimRequests[1]?.body)
      expect(cloud.checkpoints).toHaveLength(2)
      expect(cloud.checkpoints[0]).toEqual(cloud.checkpoints[1])
      expect(cloud.checkpoints.slice(0, 1)).toEqual([
        {
          execution,
          operationId: Operation.id("checkpoint", "attempt-1", 5),
          firstSequence: 5,
          events: [{ _tag: "Usage", ...usage }],
        },
      ])
      expect(cloud.completions).toHaveLength(4)
      expect(
        new Set(cloud.completions.map((input) => input.operationId)).size,
      ).toBe(1)
      expect(cloud.completions[3]?.checkpoint.firstSequence).toBe(6)
      const reconcile = cloud.requests.find(
        (request) => request.path === "cloud-state/reconcile",
      )
      expect(reconcile?.body).toMatchObject({
        protocolVersion: 1,
        previousIncarnationId: "process-0",
        predecessor: "LockAcquired",
      })
    }).pipe(
      Effect.provide(
        Executor.layer.pipe(Layer.provide([cloud.client, machine, turns])),
      ),
    ),
  )
})

test("contact loss between actions leaves an unresolved attempt, not an outcome or a replacement execution", async () => {
  const cloud = await fixture()
  let actions = 0
  const turns = Layer.succeed(TurnExecutor, {
    run: Effect.fnUntraced(function* (
      _ref: P.ExecutionRef,
      _snapshot: P.Snapshot,
      authority: Authority,
    ) {
      yield* authority.beforeAction
      actions++
      cloud.rejectHeartbeat()
      yield* authority.beforeAction
      actions++
      return { _tag: "Answered", summary: "not reached" } satisfies P.Outcome
    }),
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      const executor = yield* Executor.Executor
      yield* Effect.result(executor.pass)
      cloud.restoreHeartbeat()
      const again = yield* Effect.result(executor.pass)
      expect(again).toMatchObject({
        _tag: "Failure",
        failure: { reason: "Unresolved" },
      })
      expect(actions).toBe(1)
      expect(cloud.claims()).toBe(1)
      expect(cloud.completions).toEqual([])
    }).pipe(
      Effect.provide(
        Executor.layer.pipe(Layer.provide([cloud.client, machine, turns])),
      ),
    ),
  )
})

test("a process retries its own acknowledged claim when hydration contact was lost, without treating itself as a dead predecessor", async () => {
  const cloud = await fixture()
  const payload = {
    _tag: "Plugin",
    plugin: "custom",
    input: { nested: { original: true } },
  }
  const nativeState = {
    version: 1,
    sourceSessionId: "source-session",
    thread: "discord:original",
    createdAt: 1,
    endedAt: null,
    kind: "thread",
    chunks: { retained: "original chunk" },
    generation: 7,
    fingerprint: "original-fingerprint",
    lastMessageId: "original-message",
    lastMessageAt: 2,
    tasks: [{ id: "uncertain-task", kind: "bash" }],
    targetChatSource: {
      connection: "discord",
      attachments: ["original-attachment"],
    },
  }
  cloud.setSnapshot({
    ...snapshot,
    threadId: "chat-thread:canonical",
    startedAt: 1234,
    reset: {
      previousSessionId: "previous-session",
      operationId: "reset-operation",
    },
    payload,
    nativeState,
  })
  cloud.failHydration()
  let ran = 0
  const turns = Layer.succeed(TurnExecutor, {
    run: (_execution, restored) =>
      Effect.sync(() => {
        expect(restored.threadId).toBe("chat-thread:canonical")
        expect(restored.startedAt).toBe(1234)
        expect(restored.reset).toEqual({
          previousSessionId: "previous-session",
          operationId: "reset-operation",
        })
        expect(restored.payload).toEqual(payload)
        expect(restored.nativeState).toEqual(nativeState)
        ran++
        return { _tag: "Stopped" }
      }),
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      const executor = yield* Executor.Executor
      const first = yield* Effect.result(executor.pass)
      expect(first._tag).toBe("Failure")
      expect(ran).toBe(0)
      yield* executor.pass
      expect(ran).toBe(1)
      const claims = cloud.requests.filter(
        (entry) => entry.path === "/api/execution/claim",
      )
      expect(claims).toHaveLength(4)
      expect(
        claims.every(
          (entry) =>
            JSON.stringify(entry.body) === JSON.stringify(claims[0]?.body),
        ),
      ).toBe(true)
      expect(
        cloud.requests.filter(
          (entry) => entry.path === "/api/execution/attempts",
        ),
      ).toHaveLength(1)
      expect(cloud.completions).toHaveLength(1)
    }).pipe(
      Effect.provide(
        Executor.layer.pipe(
          Layer.provide([cloud.nativeClient, machine, turns]),
        ),
      ),
    ),
  )
})

test("unresolved reconciliation and a granted execution for another machine cannot reach local execution", async () => {
  const cloud = await fixture()
  let ran = 0
  const turns = Layer.succeed(TurnExecutor, {
    run: () =>
      Effect.sync(() => {
        ran++
        return { _tag: "Stopped" }
      }),
  })
  const run = Effect.fnUntraced(
    function* () {
      const executor = yield* Executor.Executor
      return yield* Effect.result(executor.pass)
    },
    Effect.provide(
      Executor.layer.pipe(Layer.provide([cloud.client, machine, turns])),
    ),
  )
  cloud.wrongMachine()
  expect(await Effect.runPromise(run())).toMatchObject({
    _tag: "Failure",
    failure: { reason: "WrongExecution" },
  })
  cloud.unresolved()
  expect(await Effect.runPromise(run())).toMatchObject({
    _tag: "Failure",
    failure: { reason: "Unresolved" },
  })
  expect(ran).toBe(0)
  expect(cloud.claims()).toBe(1)
})

test("native Clanka hydrates cloud history over HTTP and commits its cumulative usage and answer using the server wire protocol", async () => {
  const cloud = await fixture()
  const opened: Array<P.ExecutionRef> = []
  await Effect.runPromise(
    Effect.gen(function* () {
      const previous = Prompt.userMessage({
        content: [Prompt.textPart({ text: "stale original message" })],
      })
      const fresh = Prompt.userMessage({
        content: [
          Prompt.textPart({ text: "original message already admitted" }),
        ],
      })
      const later = Prompt.assistantMessage({
        content: [Prompt.textPart({ text: "later-page-history" })],
      })
      const history = yield* Schema.encodeEffect(
        Schema.Array(Schema.toCodecJson(Prompt.Message)),
      )([previous, later])
      const freshHistory = yield* Schema.encodeEffect(
        Schema.Array(Schema.toCodecJson(Prompt.Message)),
      )([fresh, later])
      const sortedHistory = yield* Schema.decodeEffect(
        Schema.fromJsonString(Schema.Array(Schema.Json)),
      )(HistoryCodec.canonicalJson(freshHistory))
      const environment = new AgentExecutor.ExecutionEnvironment({
        cwd: "/fixture-native",
        baseline: [],
        seen: [],
      })
      const encodedEnvironment = yield* Schema.encodeEffect(
        Schema.toCodecJson(AgentExecutor.ExecutionEnvironment),
      )(environment)
      cloud.setSnapshot({
        ...snapshot,
        threadId: "chat-thread:stale",
        payload: {
          _tag: "Plugin",
          plugin: "custom",
          input: { revision: "stale" },
        },
        history,
        environment: encodedEnvironment,
        system: "frozen native system",
      })
      cloud.replaceSnapshotOnConflict({
        ...snapshot,
        threadId: "chat-thread:fresh",
        payload: {
          _tag: "Plugin",
          plugin: "custom",
          input: { revision: "fresh" },
        },
        history: sortedHistory,
        environment: encodedEnvironment,
        system: "frozen native system",
      })
      let modelCalls = 0
      const model = yield* LanguageModel.make({
        generateText: () => Effect.die("only native streaming should be used"),
        streamText: (options) => {
          modelCalls++
          const systems = options.prompt.content.filter(
            (message) => message.role === "system",
          )
          expect(systems).toHaveLength(1)
          expect(systems[0]?.content).toBe("frozen native system")
          const prompt = JSON.stringify(options.prompt.content)
          expect(prompt).toContain("original message already admitted")
          expect(prompt).toContain("later-page-history")
          expect(prompt).not.toContain("stale original message")
          expect(prompt).toContain("restart")
          expect(prompt).toContain("frozen native system")
          return Stream.make(
            Response.makePart("text-start", { id: "answer" }),
            Response.makePart("text-delta", {
              id: "answer",
              delta: "native answer",
            }),
            Response.makePart("text-end", { id: "answer" }),
            Response.makePart("finish", {
              reason: "stop",
              usage: new Response.Usage({
                inputTokens: {
                  total: 3,
                  uncached: 2,
                  cacheRead: 1,
                  cacheWrite: 0,
                },
                outputTokens: { total: 2, text: 2, reasoning: 0 },
              }),
            }),
          )
        },
      })
      const sessions = Layer.succeed(Clanka.LocalSession, {
        open: Effect.fnUntraced(function* (
          ref: P.ExecutionRef,
          restored: P.Snapshot,
        ) {
          opened.push(ref)
          expect(restored.threadId).toBe("chat-thread:fresh")
          expect(restored.payload).toEqual({
            _tag: "Plugin",
            plugin: "custom",
            input: { revision: "fresh" },
          })
          const agent = yield* Agent.makeWith({}).pipe(
            Effect.provideService(AgentExecutor.AgentExecutor, {
              capabilities: Effect.succeed(
                new AgentExecutor.Capabilities({
                  toolsDts: "",
                  instructions: Option.none(),
                  environment,
                  tools: [],
                }),
              ),
              execute: () =>
                Stream.die("this scenario must not run shell tools"),
              executeUnsafe: () =>
                Effect.die("this scenario must not run unsafe tools"),
            }),
          )
          return {
            agent,
            model: Context.mergeAll(
              Context.make(LanguageModel.LanguageModel, model),
              Context.make(Model.ProviderName, "fixture"),
              Context.make(Model.ModelName, "fixture"),
              Context.make(Agent.ConversationMode, true),
            ),
            redact: (event: P.Event) => Effect.succeed(event),
            redactOutcome: (outcome: P.Outcome) => Effect.succeed(outcome),
            stop: Effect.void,
            failed: Effect.never,
            setBarrier: () => {},
          }
        }),
      })
      const turns = Clanka.layer.pipe(Layer.provide(sessions))
      yield* Effect.gen(function* () {
        const executor = yield* Executor.Executor
        yield* executor.pass
      }).pipe(
        Effect.provide(
          Executor.layer.pipe(
            Layer.provide([cloud.nativeClient, machine, turns]),
          ),
        ),
      )
      expect(modelCalls).toBe(1)
      expect(opened).toEqual([execution])
      expect(cloud.snapshot().history.length).toBeGreaterThan(1)
      expect(
        cloud.checkpoints
          .flatMap((checkpoint) => checkpoint.events)
          .some(
            (event) =>
              event._tag === "History" &&
              typeof event.message === "object" &&
              event.message !== null &&
              "_tag" in event.message &&
              event.message._tag === "HistoryReplaced",
          ),
      ).toBe(false)
      expect(cloud.completions).toHaveLength(1)
      expect(cloud.completions[0]?.outcome).toEqual({
        _tag: "Succeeded",
        result: { summary: "native answer" },
      })
      const usage = cloud.checkpoints
        .flatMap((entry) => entry.events)
        .find((event) => event._tag === "Usage")
      expect(usage).toMatchObject({
        inputTokens: 10,
        outputTokens: 4,
        cacheRead: 1,
      })
      expect(
        cloud.requests.filter(
          (request) => request.path === "/api/execution/snapshot",
        ).length,
      ).toBe(4)
    }),
  )
})

test("opt-in daemon runs native cloud tools without opening local authoritative application storage", async () => {
  const cloud = await fixture()
  const discord = await FakeDiscord.rest()
  const ownerId = "700000000000000001"
  const threadId = "800000000000000001"
  const messageId = "710000000000000001"
  discord.sent({
    id: messageId,
    channel: threadId,
    author: ownerId,
    content: "continue",
  })
  cloud.holdWork()
  cloud.setSnapshot({
    ...snapshot,
    history: [],
    environment: null,
    system: null,
    promptHeld: false,
    resumed: false,
    committedThrough: -1,
    threadId: "canonical-thread",
    metadata: {
      _tag: "ChatSource",
      version: 1,
      connection: "fixture",
      platform: "discord",
      threadId,
      messageId,
      actorId: ownerId,
      attachments: [],
    },
  })
  const model = await FakeModel.start()
  model.script([
    FakeModel.runs(`
      const inherited = await run("printenv CHAD_CLOUD_MACHINE_TOKEN CHAD_CLOUD_OWNER_TOKEN || true");
      if (inherited.trim()) throw new Error("machine credential reached a child process");
      console.log(await run("printf '%s' fixture-machine-token fixture-owner-transport"));
      await todosCapture({
        id: "cloud-only",
        title: "Cloud task",
        description: "Never stored in the local plugin snapshot",
        project: null,
        priority: 1
      });
      await notesCapture({id: "cloud-note", title: "Cloud note", body: "Exact Markdown\\n\\n**Kept in Cloudflare**", project: null});
      console.log(await sendMessage("Cloud-backed plugin update"));
    `),
    { text: "completed fixture-machine-token fixture-owner-transport" },
  ])
  const directory = mkdtempSync(join(tmpdir(), "chad-cloud-mode-"))
  const data = join(directory, "data")
  mkdirSync(data)
  const variables = {
    CHAD_DATA: data,
    CHAD_MODEL: "openai-compat/fake",
    CHAD_OPENAI_API_URL: model.url,
    CHAD_OPENAI_API_KEY: "fake-key",
    CHAD_CLOUD_URL: cloud.config.url,
    CHAD_CLOUD_MACHINE_ID: cloud.config.machineId,
    CHAD_CLOUD_WORKSPACE_ID: "workspace",
    CHAD_CLOUD_MACHINE_TOKEN: "fixture-machine-token",
    CHAD_CLOUD_OWNER_TOKEN: "fixture-owner-transport",
  }
  const saved = Object.keys(variables).map((name) => ({
    name,
    value: process.env[name],
  }))
  for (const [name, value] of Object.entries(variables))
    process.env[name] = value
  const http = Layer.effect(
    HttpClient.HttpClient,
    Effect.map(HttpClient.HttpClient, (client) =>
      HttpClient.make((request) => {
        if (request.url.startsWith(FakeDiscord.restRoot))
          return client.execute(
            HttpClientRequest.setUrl(
              request,
              discord.url + request.url.slice(FakeDiscord.restRoot.length),
            ),
          )
        if (
          ![new URL(model.url).origin, cloud.config.url].includes(
            new URL(request.url).origin,
          )
        )
          return Effect.die("unexpected non-fixture HTTP origin")
        return client.execute(request)
      }),
    ),
  ).pipe(Layer.provide(FetchHttpClient.layer))
  const connector = ManagedRuntime.make(
    Discord.adapter({
      name: "fixture",
      kind: "discord",
      token: "fixture-discord-token",
      owners: [ownerId],
    }).pipe(Layer.provideMerge(Chat.layer), Layer.provideMerge(http)),
  )
  onTestFinished(() => connector.dispose())
  const connectorConfig = {
    url: cloud.config.url,
    connectorId: "gateway",
    clientId: "gateway-client",
    token: Redacted.make("fixture-connector-token"),
  }
  const delivery = await connector.runPromise(
    Effect.gen(function* () {
      const chat = yield* Chat.Chat
      return yield* ChatDelivery.make({
        config: connectorConfig,
        workspaceId: "workspace",
        connections: ["fixture"],
        chats: { get: () => Effect.succeed(chat) },
      })
    }),
  )
  cloud.setChatDispatcher(() => connector.runPromise(delivery.flush()))
  const running = runDaemon({
    chat: () => Layer.empty,
    httpClient: Layer.effect(
      HttpClient.HttpClient,
      Effect.map(HttpClient.HttpClient, (client) =>
        HttpClient.make((request) => {
          if (request.url.startsWith(FakeDiscord.restRoot))
            return Effect.die("An executor must not contact Discord directly")
          return client.execute(request)
        }),
      ),
    ).pipe(Layer.provide(FetchHttpClient.layer)),
    webSocketConstructor: NodeSocket.layerWebSocketConstructor,
    timings: defaults,
    plugins: [
      { name: "todos", plugin: todosPlugin },
      { name: "send-message", plugin: sendMessagePlugin },
    ],
  })
  for (const entry of saved) {
    if (entry.value === undefined) delete process.env[entry.name]
    else process.env[entry.name] = entry.value
  }
  let stopped = false
  onTestFinished(async () => {
    if (!stopped) process.emit("SIGTERM")
    await running
    await model.close()
    await discord.close()
    rmSync(directory, { recursive: true, force: true })
  })
  cloud.offerWork()
  await Promise.race([
    cloud.completed,
    running.then((code) => {
      throw new Error(
        `cloud daemon ended before completion: ${code}; cloud paths: ${cloud.requests.map(({ path }) => path).join(", ")}; Discord paths: ${discord
          .calls()
          .map(({ path }) => path)
          .join(", ")}`,
      )
    }),
  ])
  expect(cloud.tasks.map((task) => task.id)).toEqual(["cloud-only"])
  expect(cloud.notes.map(({ id, body }) => ({ id, body }))).toEqual([
    { id: "cloud-note", body: "Exact Markdown\n\n**Kept in Cloudflare**" },
  ])
  const answer = [...cloud.notices.values()].find((notice) =>
    notice.key.startsWith("turn-answer/"),
  )
  expect(answer?.delivery._tag).toBe("Pending")
  const connectorChat = await connector.runPromise(Chat.Chat)
  const notices = await connector.runPromise(
    Delivery.make({
      config: connectorConfig,
      workspaceId: "workspace",
      connections: ["fixture"],
      post: Effect.fnUntraced(function* (destination, _direct, text) {
        expect(destination).toEqual({
          connection: "fixture",
          thread: `discord:${threadId}`,
        })
        yield* ChatMarkdown.post(
          ChatThread.make("discord", threadId),
          text,
        ).pipe(Effect.provideService(Chat.Chat, connectorChat))
      }),
    }),
  )
  await connector.runPromise(notices.flush())
  const replies = await discord.answers(threadId, 2)
  expect(replies).toHaveLength(2)
  expect(replies[0]?.body?.["content"]).toBe("Cloud-backed plugin update")
  expect(
    cloud.requests.some(
      ({ path, body }) =>
        path === "/api/persistence/chat/enqueue" &&
        Schema.is(ChatOperation.Request)(body) &&
        body.operation._tag === "post" &&
        body.operation.markdown === "Cloud-backed plugin update",
    ),
  ).toBe(true)
  expect(JSON.stringify(replies)).not.toContain("fixture-machine-token")
  expect(JSON.stringify(replies)).not.toContain("fixture-owner-transport")
  expect(cloud.completions).toHaveLength(1)
  expect(JSON.stringify(cloud.completions)).not.toContain(
    "fixture-machine-token",
  )
  expect(JSON.stringify(cloud.snapshot().history)).not.toContain(
    "fixture-machine-token",
  )
  expect(JSON.stringify(cloud.snapshot())).not.toContain(
    "fixture-owner-transport",
  )
  expect(JSON.stringify(cloud.completions)).not.toContain(
    "fixture-owner-transport",
  )
  expect(existsSync(join(data, "db/chad.db"))).toBe(false)
  const tokenFile = join(directory, "synthetic-token")
  writeFileSync(tokenFile, "fixture-unused-discord-token")
  const changed = await chad(
    ["connection", "add", "discord", "--token-file", tokenFile],
    { CHAD_DATA: data },
  )
  expect(changed.code).toBe(1)
  expect(changed.stderr).toContain(
    "this executor does not manage chat connections",
  )
  expect(existsSync(join(data, "secrets/connections.json"))).toBe(false)
  stopped = true
  process.emit("SIGTERM")
  expect(await running).toBe(0)
})
