import * as Agent from "clanka/Agent"
import * as AgentExecutor from "clanka/AgentExecutor"
import * as AgentOutput from "clanka/AgentOutput"
import {
  Context,
  Deferred,
  Effect,
  Layer,
  MutableRef,
  Schema,
  Stream,
} from "effect"
import { LanguageModel, Model, Prompt } from "effect/ai"
import { expect, test } from "vitest"
import * as Clanka from "../../src/executor/Clanka.ts"
import * as CommandExecution from "../../src/executor/CommandExecution.ts"
import * as P from "../../src/executor/Protocol.ts"
import { TurnExecutor } from "../../src/executor/TurnExecutor.ts"
import * as HistoryCodec from "../../src/executor/HistoryCodec.ts"
import { imageLimit } from "../../src/daemon/Attachments.ts"
import * as W from "../../src/executor/Wire.ts"

test("reserved status executes without model history, redacts and bounds results, and honors stop and execution fences", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const execution: P.ExecutionRef = {
        sessionId: "session",
        requestKey: "status-request",
        turnId: "status-turn",
        attemptId: "attempt",
        machine: { machineId: "desktop", incarnationId: "process" },
      }
      const command = {
        _tag: "Command",
        command: "status",
        target: {
          workspaceId: "workspace",
          connectionId: "discord",
          threadId: "provider-thread",
          actorId: "owner",
          eventId: "interaction/status",
        },
      }
      const snapshot: P.Snapshot = {
        payload: command,
        history: [],
        environment: null,
        system: null,
        prompt: "",
        promptHeld: false,
        resumed: false,
        committedThrough: -1,
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          cacheRead: 0,
          cacheWrite: 0,
          contextTokens: 0,
        },
      }
      const checkpoints: P.Event[] = []
      let stop = false
      let stopDuringStatus = false
      let revoked = false
      let commandApproved = true
      let safe: "on" | "off" = "off"
      const models: Array<typeof W.ModelSettings.Type> = []
      let report = "Recent: fixture-secret"
      const acknowledged = new Set<string>()
      const authority = {
        beforeAction: Effect.suspend(() =>
          revoked
            ? Effect.fail(
                new P.CloudError({
                  operation: "heartbeat",
                  reason: "WrongExecution",
                }),
              )
            : Effect.void,
        ),
        checkpoint: (event: P.Event) =>
          Effect.sync(() => {
            checkpoints.push(event)
          }),
        controls: Effect.sync(() => ({
          controls: stop
            ? [
                {
                  execution,
                  operationId: "stop",
                  control: {
                    _tag: "Stop" as const,
                    reason: "Owner requested stop",
                  },
                  acknowledged: acknowledged.has("stop"),
                },
              ]
            : [],
          next: null,
        })),
        acknowledge: (id: string) =>
          Effect.sync(() => {
            acknowledged.add(id)
          }),
      }
      const executor = CommandExecution.make({
        fallback: TurnExecutor.of({
          run: () =>
            Effect.succeed({
              _tag: "Answered",
              summary: "ordinary model turn",
            }),
        }),
        status: Effect.sync(() => {
          if (stopDuringStatus) stop = true
          return report
        }),
        authorize: () =>
          Effect.suspend(() =>
            commandApproved
              ? Effect.void
              : Effect.fail(
                  new P.CloudError({
                    operation: "command-authorize",
                    reason: "Rejected",
                    status: 403,
                  }),
                ),
          ),
        safe: Effect.fnUntraced(function* (to, verify) {
          if (!(yield* verify)) return "Command refused"
          if (to !== undefined) safe = to
          return `Safe mode: ${safe}`
        }),
        model: Effect.fnUntraced(function* (request, verify) {
          expect(yield* verify).toBe(true)
          models.push(request)
          return "Model result: fixture-secret"
        }),
        mention: () => Effect.succeed("Mention required"),
        redact: (text) => text.replaceAll("fixture-secret", "[redacted]"),
      })
      expect(yield* executor.run(execution, snapshot, authority)).toEqual({
        _tag: "Answered",
        summary: "```\nRecent: [redacted]\n```",
      })
      report = "🪐".repeat(6000)
      const bounded = yield* executor.run(execution, snapshot, authority)
      expect(bounded._tag).toBe("Answered")
      if (bounded._tag !== "Answered")
        return yield* Effect.die("missing status")
      expect(bounded.summary.length).toBeLessThanOrEqual(4096)
      expect(
        new TextEncoder().encode(bounded.summary).byteLength,
      ).toBeLessThanOrEqual(16384)
      expect(bounded.summary).toContain("Status truncated")
      expect(bounded.summary.endsWith("\n```")).toBe(true)
      stopDuringStatus = true
      expect(yield* executor.run(execution, snapshot, authority)).toEqual({
        _tag: "Stopped",
      })
      expect(acknowledged.has("stop")).toBe(true)
      stopDuringStatus = false
      stop = false
      revoked = true
      expect(
        yield* executor.run(execution, snapshot, authority).pipe(Effect.flip),
      ).toMatchObject({ reason: "WrongExecution" })
      revoked = false
      const safeSnapshot = {
        ...snapshot,
        payload: { ...command, command: "safe", to: "on" },
      }
      expect(yield* executor.run(execution, safeSnapshot, authority)).toEqual({
        _tag: "Answered",
        summary: "Safe mode: on",
      })
      expect(
        yield* executor.run(
          execution,
          { ...safeSnapshot, resumed: true },
          authority,
        ),
      ).toEqual({
        _tag: "Answered",
        summary: "Safe mode: on",
      })
      commandApproved = false
      expect(
        yield* executor
          .run(
            execution,
            {
              ...safeSnapshot,
              payload: { ...command, command: "safe", to: "off" },
            },
            authority,
          )
          .pipe(Effect.flip),
      ).toMatchObject({ status: 403 })
      expect(safe).toBe("on")
      commandApproved = true
      expect(
        yield* executor.run(
          execution,
          {
            ...snapshot,
            payload: {
              ...command,
              command: "mention",
              mention: { kind: "channel", known: false },
            },
          },
          authority,
        ),
      ).toEqual({
        _tag: "Answered",
        summary: "Mention required",
      })
      const modelSnapshot = {
        ...snapshot,
        payload: {
          ...command,
          command: "model",
          model: { main: "openai/next", subagent: null, fast: false },
        },
      }
      expect(yield* executor.run(execution, modelSnapshot, authority)).toEqual({
        _tag: "Answered",
        summary: "Model result: [redacted]",
      })
      expect(models).toEqual([
        { main: "openai/next", subagent: null, fast: false },
      ])
      const uncertain = yield* executor.run(
        execution,
        { ...modelSnapshot, resumed: true },
        authority,
      )
      expect(uncertain).toMatchObject({
        _tag: "Answered",
        summary: expect.stringContaining("I did not repeat the change"),
      })
      expect(models).toHaveLength(1)
      yield* executor.run(
        execution,
        {
          ...modelSnapshot,
          resumed: true,
          payload: { ...command, command: "model" },
        },
        authority,
      )
      expect(models).toEqual([
        { main: "openai/next", subagent: null, fast: false },
        {},
      ])
      for (const payload of [
        { ...command, command: "unsupported" },
        { ...command, model: {} },
        { ...command, command: "model", to: "on" },
        { ...command, command: "model", model: { fast: "on" } },
        { ...command, to: "on" },
        { ...command, command: "safe", to: "unrecognized" },
        { ...command, target: { ...command.target, actorId: "" } },
        { ...command, secret: "never valid command input" },
      ]) {
        expect(
          yield* executor
            .run(execution, { ...snapshot, payload }, authority)
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "InvalidHistory" })
      }
      expect(
        yield* executor.run(
          execution,
          {
            ...snapshot,
            payload: { _tag: "Message", text: "hello", source: "chat:discord" },
          },
          authority,
        ),
      ).toEqual({ _tag: "Answered", summary: "ordinary model turn" })
      expect(checkpoints).toEqual([])
    }),
  )
})

test("the Clanka capability restores history and usage, sends the restart note, and redacts checkpoints and the final result", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const previous = Prompt.userMessage({
        content: [Prompt.textPart({ text: "earlier" })],
      })
      const model = yield* LanguageModel.make({
        generateText: () => Effect.die("the fixture must not call a model"),
        streamText: () => Stream.die("the fixture must not call a model"),
      })
      const environment = new AgentExecutor.ExecutionEnvironment({
        cwd: "/fixture",
        baseline: [],
        seen: [],
      })
      const encodedEnvironment = yield* Schema.encodeEffect(
        Schema.toCodecJson(AgentExecutor.ExecutionEnvironment),
      )(environment)
      const encodedHistory = yield* Schema.encodeEffect(
        Schema.Array(Schema.toCodecJson(Prompt.Message)),
      )([previous])
      const events: Array<P.Event> = []
      let authorized = 0
      let openedTurn: string | undefined
      const agent: Agent.Agent = {
        [Agent.TypeId]: Agent.TypeId,
        history: MutableRef.make(Prompt.empty),
        environment: MutableRef.make(
          new AgentExecutor.ExecutionEnvironment({
            cwd: "/not-restored",
            baseline: [],
            seen: [],
          }),
        ),
        steer: () => Effect.void,
        send: (options) =>
          Effect.sync(() => {
            expect(agent.history.current.content).toEqual([previous])
            expect(agent.environment.current.cwd).toBe("/fixture")
            const prompt = Prompt.make(options.prompt)
            const text = JSON.stringify(prompt.content)
            expect(text).toContain("restart")
            expect(text).not.toContain("do not repeat this prompt")
            MutableRef.set(
              agent.history,
              Prompt.fromMessages([previous, ...prompt.content]),
            )
            return Stream.make(
              new AgentOutput.HistoryAppended({ messages: prompt.content }),
              new AgentOutput.Usage({
                inputTokens: 3,
                outputTokens: 1,
                cacheRead: 2,
                cacheWrite: 0,
                contextTokens: 5,
              }),
            ).pipe(
              Stream.concat(
                Stream.fail(
                  new AgentOutput.AgentFinished({ summary: "private" }),
                ),
              ),
            )
          }),
      }
      const sessions = Layer.succeed(Clanka.LocalSession, {
        open: (execution) =>
          Effect.sync(() => {
            openedTurn = execution.turnId
            return {
              agent,
              stop: Effect.void,
              failed: Effect.never,
              setBarrier: () => {},
              model: Context.mergeAll(
                Context.make(LanguageModel.LanguageModel, model),
                Context.make(Model.ProviderName, "fixture"),
                Context.make(Model.ModelName, "fixture"),
              ),
              redact: (event: P.Event) =>
                Effect.succeed(
                  event._tag === "Usage"
                    ? event
                    : {
                        ...event,
                        environment: {
                          cwd: "/redacted",
                          baseline: [],
                          seen: [],
                        },
                      },
                ),
              redactOutcome: () =>
                Effect.succeed<P.Outcome>({
                  _tag: "Answered",
                  summary: "[redacted]",
                }),
            }
          }),
      })
      const outcome = yield* Effect.gen(function* () {
        const executor = yield* TurnExecutor
        return yield* executor.run(
          {
            sessionId: "session",
            requestKey: "request",
            turnId: "original-turn",
            attemptId: "replacement-attempt",
            machine: { machineId: "desktop", incarnationId: "new-process" },
          },
          {
            history: encodedHistory,
            environment: encodedEnvironment,
            system: "frozen system",
            prompt: "do not repeat this prompt",
            promptHeld: true,
            resumed: true,
            usage: {
              inputTokens: 8,
              outputTokens: 4,
              cacheRead: 1,
              cacheWrite: 0,
              contextTokens: 12,
            },
            committedThrough: 3,
          },
          {
            controls: Effect.succeed({ controls: [], next: null }),
            acknowledge: () => Effect.void,
            beforeAction: Effect.sync(() => {
              authorized++
            }),
            checkpoint: (event) =>
              Effect.sync(() => {
                events.push(event)
              }),
          },
        )
      }).pipe(Effect.provide(Clanka.layer.pipe(Layer.provide(sessions))))
      expect(openedTurn).toBe("original-turn")
      expect(authorized).toBe(1)
      expect(outcome).toEqual({ _tag: "Answered", summary: "[redacted]" })
      expect(events).toHaveLength(2)
      expect(events[0]).toMatchObject({
        environment: { cwd: "/redacted" },
      })
      expect(events[1]).toEqual({
        _tag: "Usage",
        usage: {
          inputTokens: 11,
          outputTokens: 5,
          cacheRead: 3,
          cacheWrite: 0,
          contextTokens: 5,
        },
      })
    }),
  )
})

test("steer provenance is prepared once and consumed controls finish checkpointing and acknowledgement before the turn completes", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const consumed = yield* Deferred.make<void>()
      const order: Array<string> = []
      const execution: P.ExecutionRef = {
        sessionId: "session",
        requestKey: "request",
        turnId: "turn",
        attemptId: "attempt",
        machine: { machineId: "machine", incarnationId: "process" },
      }
      const metadata = {
        _tag: "ChatSource",
        version: 1,
        connection: "discord",
        platform: "discord",
        threadId: "thread",
        messageId: "steer-message",
        actorId: "owner",
        attachments: ["original-image"],
      }
      const controls = yield* Schema.decodeEffect(W.Controls)({
        controls: [
          {
            execution,
            operationId: "steer-control",
            acknowledged: false,
            control: { _tag: "Steer", text: "inspect the file", metadata },
          },
        ],
        next: null,
      })
      const model = yield* LanguageModel.make({
        generateText: () => Effect.die("fixture must not call a model"),
        streamText: () => Stream.die("fixture must not call a model"),
      })
      const agent = Agent.Agent.of({
        [Agent.TypeId]: Agent.TypeId,
        history: MutableRef.make(Prompt.empty),
        environment: MutableRef.make(
          new AgentExecutor.ExecutionEnvironment({
            cwd: "/fixture",
            baseline: [],
            seen: [],
          }),
        ),
        send: () =>
          Effect.succeed(
            Stream.fromEffect(Deferred.await(consumed)).pipe(
              Stream.drain,
              Stream.concat(
                Stream.fail(new AgentOutput.AgentFinished({ summary: "done" })),
              ),
            ),
          ),
        steer: (text) =>
          Effect.sync(() => {
            expect(text).toBe("inspect the file\nsaved to inbox/image.png")
            MutableRef.set(
              agent.history,
              Prompt.fromMessages([
                Prompt.userMessage({ content: [Prompt.textPart({ text })] }),
              ]),
            )
            order.push("consumed")
          }),
      })
      const sessions = Layer.succeed(Clanka.LocalSession, {
        open: () =>
          Effect.succeed({
            agent,
            stop: Effect.void,
            failed: Effect.never,
            setBarrier: () => {},
            model: Context.mergeAll(
              Context.make(LanguageModel.LanguageModel, model),
              Context.make(Model.ProviderName, "fixture"),
              Context.make(Model.ModelName, "fixture"),
            ),
            prepareSteer: (text, source) =>
              Effect.sync(() => {
                order.push("prepared")
                expect(source).toEqual(metadata)
                return text + "\nsaved to inbox/image.png"
              }),
            acceptedSteer: (source) =>
              Effect.sync(() => {
                expect(source).toEqual(metadata)
                order.push("accepted")
              }).pipe(
                Effect.andThen(Deferred.succeed(consumed, undefined)),
                Effect.asVoid,
              ),
            redact: Effect.succeed,
            redactOutcome: Effect.succeed,
          }),
      })
      const outcome = yield* Effect.gen(function* () {
        const turns = yield* TurnExecutor
        return yield* turns.run(
          execution,
          {
            history: [],
            environment: null,
            system: null,
            prompt: "previous",
            promptHeld: true,
            resumed: false,
            committedThrough: -1,
            usage: {
              inputTokens: 0,
              outputTokens: 0,
              cacheRead: 0,
              cacheWrite: 0,
              contextTokens: 0,
            },
          },
          {
            beforeAction: Effect.void,
            controls: Effect.succeed(controls),
            checkpoint: () =>
              Effect.sync(() => {
                order.push("checkpoint")
              }),
            acknowledge: () =>
              Effect.yieldNow.pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    order.push("acknowledged")
                  }),
                ),
              ),
          },
        )
      }).pipe(Effect.provide(Clanka.layer.pipe(Layer.provide(sessions))))
      expect(outcome._tag).toBe("Answered")
      expect(order).toEqual([
        "prepared",
        "consumed",
        "accepted",
        "checkpoint",
        "acknowledged",
      ])
    }),
  )
})

test("oversized native image history is redacted before encoding and published only through a complete staged replacement", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const image = new Uint8Array(imageLimit)
      for (let index = 0; index < image.length; index++)
        image[index] = index % 251
      const prompt = Prompt.userMessage({
        content: [
          Prompt.textPart({
            text:
              "a" + "😀".repeat(65530) + "fixture-secret" + "z".repeat(400000),
          }),
          Prompt.filePart({
            mediaType: "image/png",
            fileName: "original.png",
            data: image,
          }),
        ],
      })
      const model = yield* LanguageModel.make({
        generateText: () => Effect.die("fixture must not call a model"),
        streamText: () => Stream.die("fixture must not call a model"),
      })
      const agent = Agent.Agent.of({
        [Agent.TypeId]: Agent.TypeId,
        history: MutableRef.make(Prompt.empty),
        environment: MutableRef.make(
          new AgentExecutor.ExecutionEnvironment({
            cwd: "/fixture",
            baseline: [],
            seen: [],
          }),
        ),
        steer: () => Effect.void,
        send: (options) =>
          Effect.sync(() => {
            const messages = Prompt.make(options.prompt).content
            MutableRef.set(agent.history, Prompt.fromMessages(messages))
            return Stream.make(
              new AgentOutput.HistoryAppended({ messages }),
            ).pipe(
              Stream.concat(
                Stream.fail(new AgentOutput.AgentFinished({ summary: "done" })),
              ),
            )
          }),
      })
      const events: Array<P.Event> = []
      let failPublication = true
      let currentPrompt = Prompt.userMessage({
        content: [Prompt.textPart({ text: "owner".repeat(40000) })],
      })
      let currentPrefix: ReadonlyArray<Prompt.Message> = [1, 2].map((index) =>
        Prompt.userMessage({
          content: [
            Prompt.textPart({ text: `${index}${"context".repeat(30000)}` }),
          ],
        }),
      )
      const sessions = Layer.succeed(Clanka.LocalSession, {
        open: () =>
          Effect.succeed({
            agent,
            prompt: currentPrompt,
            prefix: currentPrefix,
            stop: Effect.void,
            failed: Effect.never,
            setBarrier: () => {},
            model: Context.mergeAll(
              Context.make(LanguageModel.LanguageModel, model),
              Context.make(Model.ProviderName, "fixture"),
              Context.make(Model.ModelName, "fixture"),
            ),
            redact: (event) =>
              Schema.decodeEffect(Schema.fromJsonString(P.Event))(
                JSON.stringify(event).replaceAll(
                  "fixture-secret",
                  "[redacted]",
                ),
              ).pipe(Effect.orDie),
            redactOutcome: Effect.succeed,
            nativeState: () =>
              Effect.succeed({
                version: 1,
                generation: 7,
                chunks: { context: "fixture-secret" },
                tasks: [],
              }),
          }),
      })
      const execute = Effect.gen(function* () {
        const turns = yield* TurnExecutor
        yield* turns.run(
          {
            sessionId: "session",
            requestKey: "request",
            turnId: "turn",
            attemptId: "attempt",
            machine: { machineId: "machine", incarnationId: "process" },
          },
          {
            history: [],
            environment: null,
            system: null,
            prompt: "image prompt",
            promptHeld: false,
            resumed: false,
            committedThrough: -1,
            usage: {
              inputTokens: 0,
              outputTokens: 0,
              cacheRead: 0,
              cacheWrite: 0,
              contextTokens: 0,
            },
          },
          {
            beforeAction: Effect.void,
            controls: Effect.succeed({ controls: [], next: null }),
            acknowledge: () => Effect.void,
            checkpoint: (event) =>
              Effect.suspend(() => {
                if (
                  failPublication &&
                  event._tag === "HistoryReplacementChunk" &&
                  event.chunk === 1
                ) {
                  return new P.CloudError({
                    operation: "checkpoint",
                    reason: "Transport",
                  })
                }
                return Effect.sync(() => {
                  events.push(event)
                })
              }),
          },
        )
      }).pipe(Effect.provide(Clanka.layer.pipe(Layer.provide(sessions))))
      expect((yield* Effect.result(execute))._tag).toBe("Failure")
      expect(
        events.every(
          (event) => event._tag === "HistoryReplacementChunk" && !event.final,
        ),
      ).toBe(true)
      events.length = 0
      failPublication = false
      currentPrompt = prompt
      currentPrefix = []
      yield* execute
      const chunks = events.filter(
        (event) => event._tag === "HistoryReplacementChunk",
      )
      expect(chunks.length).toBeGreaterThan(20)
      expect(
        events
          .slice(0, -1)
          .every((event) => event._tag === "HistoryReplacementChunk"),
      ).toBe(true)
      expect(events.at(-1)).toEqual({
        _tag: "NativeState",
        value: {
          version: 1,
          generation: 7,
          chunks: { context: "[redacted]" },
          tasks: [],
        },
      })
      expect(chunks.every((chunk, index) => chunk.chunk === index)).toBe(true)
      expect(chunks.slice(0, -1).every((chunk) => !chunk.final)).toBe(true)
      expect(chunks.at(-1)?.final).toBe(true)
      expect(
        chunks.every(
          (chunk) =>
            new TextEncoder().encode(JSON.stringify(chunk)).length <=
            480 * 1024,
        ),
      ).toBe(true)
      const restored = yield* Effect.promise(() =>
        HistoryCodec.decode(chunks.flatMap((chunk) => chunk.messages)),
      )
      if (!restored.ok) throw new Error(restored.reason)
      expect(JSON.stringify(restored.value).includes("fixture-secret")).toBe(
        false,
      )
      const messages = yield* Schema.decodeUnknownEffect(
        Schema.Array(Schema.toCodecJson(Prompt.Message)),
      )(restored.value)
      const content = messages[0]?.content
      if (content === undefined || typeof content === "string")
        throw new Error("image message missing")
      const file = content.find((part) => part.type === "file")
      if (file?.type !== "file" || !(file.data instanceof Uint8Array))
        throw new Error("image bytes missing")
      expect(Buffer.compare(Buffer.from(file.data), Buffer.from(image))).toBe(0)
    }),
  )
})
