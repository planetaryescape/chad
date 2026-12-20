import type * as Agent from "clanka/Agent"
import { createHash } from "node:crypto"
import * as AgentExecutor from "clanka/AgentExecutor"
import {
  Context,
  Deferred,
  Effect,
  Fiber,
  Layer,
  MutableRef,
  Option,
  Schedule,
  Schema,
  Semaphore,
  Scope,
  Stream,
} from "effect"
import { type LanguageModel, type Model, Prompt } from "effect/ai"
import * as Messages from "../Messages.ts"
import * as P from "./Protocol.ts"
import * as HistoryCodec from "./HistoryCodec.ts"
import type * as NativeState from "./NativeState.ts"
import type * as PublicSession from "../Session.ts"
import type { Progress } from "./Progress.ts"
import { type Authority, TurnError, TurnExecutor } from "./TurnExecutor.ts"

export interface PreparedSession {
  readonly observe?: Progress["observe"]
  readonly removeProgress?: Progress["remove"]
  readonly agent: Agent.Agent
  readonly model: Context.Context<
    LanguageModel.LanguageModel | Model.ProviderName | Model.ModelName
  >
  readonly redact: (event: P.Event) => Effect.Effect<P.Event, TurnError>
  readonly redactOutcome: (
    outcome: P.Outcome,
  ) => Effect.Effect<P.Outcome, TurnError>
  readonly stop: Effect.Effect<void, TurnError>
  readonly failed: Effect.Effect<never, P.CloudError | TurnError>
  readonly setBarrier: (
    barrier: Effect.Effect<void, P.CloudError | TurnError>,
  ) => void
  readonly prompt?: Prompt.Message | undefined
  readonly prefix?: ReadonlyArray<Prompt.Message>
  readonly prepareSteer?: (
    text: string,
    metadata: Schema.Json | undefined,
  ) => Effect.Effect<string, TurnError | P.CloudError>
  readonly acceptedSteer?: (
    metadata: Schema.Json | undefined,
  ) => Effect.Effect<void>
  readonly system?: Parameters<Agent.Agent["send"]>[0]["system"]
  readonly frozenSystem?: (() => string | undefined) | undefined
  readonly modelSpec?: string
  readonly nativeState?:
    (() => Effect.Effect<Schema.Json | undefined, TurnError>) | undefined
  readonly stateDraft?: (() => NativeState.Draft) | undefined
  readonly publicTurn?: PublicSession.Turn | undefined
  readonly ended?: (
    outcome: P.Outcome,
    appended: ReadonlyArray<Prompt.Message>,
    compacted: boolean,
  ) => Effect.Effect<void, TurnError>
}

export class LocalSession extends Context.Service<
  LocalSession,
  {
    // This seam must reuse the daemon's prepared executor and gate tool actions, not create another Agent engine.
    readonly open: (
      execution: P.ExecutionRef,
      snapshot: P.Snapshot,
      authority: Authority,
    ) => Effect.Effect<PreparedSession, TurnError | P.CloudError, Scope.Scope>
  }
>()("chad/executor/Clanka/LocalSession") {}

const Message = Schema.toCodecJson(Prompt.Message)
const Environment = Schema.toCodecJson(AgentExecutor.ExecutionEnvironment)
const encodeHistory = Effect.fnUntraced(function* (
  messages: ReadonlyArray<Schema.Json>,
) {
  const encoded = yield* Effect.tryPromise({
    try: () => HistoryCodec.encode(messages),
    catch: () => new TurnError({ reason: "InvalidHistory" }),
  })
  if (!encoded.ok) return yield* new TurnError({ reason: "InvalidHistory" })
  return encoded.value
})

export const layer = Layer.effect(
  TurnExecutor,
  Effect.gen(function* () {
    const sessions = yield* LocalSession
    const run = Effect.fn("CloudExecutor.Clanka.run")(function* (
      execution: P.ExecutionRef,
      snapshot: P.Snapshot,
      authority: Authority,
    ) {
      const history = yield* Schema.decodeEffect(Schema.Array(Message))(
        snapshot.history,
      ).pipe(Effect.mapError(() => new TurnError({ reason: "InvalidHistory" })))
      const environment = yield* Schema.decodeEffect(
        Schema.NullOr(Environment),
      )(snapshot.environment).pipe(
        Effect.mapError(() => new TurnError({ reason: "InvalidHistory" })),
      )
      const local = yield* sessions.open(execution, snapshot, authority)
      MutableRef.set(local.agent.history, Prompt.fromMessages(history))
      if (environment !== null) {
        MutableRef.set(local.agent.environment, environment)
      }
      const messages: Array<Prompt.Message> = [...(local.prefix ?? [])]
      if (!snapshot.promptHeld) {
        messages.push(
          local.prompt ??
            Prompt.userMessage({
              content: [Prompt.textPart({ text: snapshot.prompt })],
            }),
        )
      }
      if (snapshot.resumed) {
        messages.push(
          Prompt.userMessage({
            content: [Prompt.textPart({ text: Messages.restartNote() })],
          }),
        )
      }
      yield* authority.beforeAction
      let outcome: P.Outcome | undefined
      let compacted = false
      const initial = new Set(local.agent.history.current.content)
      let stored = snapshot.history
      let storedEnvironment = snapshot.environment
      let storedSystem = snapshot.system
      let storedNativeState = snapshot.nativeState
      let nativeStateReady =
        snapshot.promptHeld && (local.prefix?.length ?? 0) === 0
      let promptCommitted = snapshot.promptHeld
      let replacementNumber = 0
      const historyMutex = yield* Semaphore.make(1)
      const save = Effect.fnUntraced(function* (event: P.Event) {
        const redacted = yield* local.redact(event)
        yield* authority.checkpoint(redacted)
      })
      const saveNativeState = Effect.fnUntraced(function* () {
        if (!nativeStateReady) return
        const value = yield* local.nativeState?.() ?? Effect.undefined
        if (value === undefined) return
        const event = yield* local.redact({ _tag: "NativeState", value })
        if (event._tag !== "NativeState")
          return yield* new TurnError({ reason: "InvalidHistory" })
        if (
          storedNativeState !== undefined &&
          HistoryCodec.canonicalJson(event.value) ===
            HistoryCodec.canonicalJson(storedNativeState)
        )
          return
        yield* authority.checkpoint(event)
        storedNativeState = event.value
      })
      const saveHistory = Effect.fnUntraced(function* () {
        const committedSystem = local.agent.history.current.content.find(
          (message) => message.role === "system",
        )
        const frozen = committedSystem?.content ?? local.frozenSystem?.()
        if (frozen !== undefined && frozen !== storedSystem) {
          yield* save({ _tag: "System", system: frozen })
          storedSystem = frozen
        }
        const rawMessages = yield* Schema.encodeEffect(Schema.Array(Message))(
          local.agent.history.current.content.filter(
            (message) => message.role !== "system",
          ),
        ).pipe(
          Effect.mapError(() => new TurnError({ reason: "InvalidHistory" })),
        )
        const rawEnvironment = yield* Schema.encodeEffect(Environment)(
          local.agent.environment.current,
        ).pipe(
          Effect.mapError(() => new TurnError({ reason: "InvalidHistory" })),
        )
        const redacted = yield* local.redact({
          _tag: "HistoryReplaced",
          messages: rawMessages,
          environment: rawEnvironment,
        })
        if (redacted._tag !== "HistoryReplaced") {
          return yield* new TurnError({ reason: "InvalidHistory" })
        }
        const { messages, environment } = redacted
        if (
          HistoryCodec.canonicalJson(messages) ===
            HistoryCodec.canonicalJson(stored) &&
          HistoryCodec.canonicalJson(environment) ===
            HistoryCodec.canonicalJson(storedEnvironment)
        ) {
          yield* saveNativeState()
          return
        }
        const prefix =
          stored.length <= messages.length &&
          stored.every(
            (message, index) =>
              messages[index] !== undefined &&
              HistoryCodec.canonicalJson(message) ===
                HistoryCodec.canonicalJson(messages[index]),
          )
        const missing = prefix ? messages.slice(stored.length) : messages
        const encoded = yield* encodeHistory(missing)
        const chunked = encoded.length !== missing.length
        const stageInitialPrompt =
          !promptCommitted &&
          new TextEncoder().encode(
            JSON.stringify({
              _tag: "HistoryAppended",
              messages: missing,
              environment,
            }),
          ).length >
            480 * 1024
        if (!prefix || chunked || stageInitialPrompt) {
          const transportMessages = prefix
            ? yield* encodeHistory(messages)
            : encoded
          const event: P.Event = {
            _tag: "HistoryReplaced",
            messages: transportMessages,
            environment,
          }
          if (
            !chunked &&
            new TextEncoder().encode(JSON.stringify(event)).length <= 480 * 1024
          ) {
            yield* save(event)
          } else {
            replacementNumber++
            const replacementId = `replace/${createHash("sha256")
              .update(`${execution.attemptId}/${replacementNumber}`)
              .digest("hex")}`
            const overhead =
              new TextEncoder().encode(JSON.stringify(environment)).length + 512
            let chunk = 0
            let batch: Array<Schema.Json> = []
            let size = overhead
            for (const message of transportMessages) {
              const bytes =
                new TextEncoder().encode(JSON.stringify(message)).length + 1
              if (overhead + bytes > 480 * 1024) {
                return yield* new TurnError({ reason: "UnsupportedHistory" })
              }
              if (size + bytes > 480 * 1024) {
                yield* save({
                  _tag: "HistoryReplacementChunk",
                  replacementId,
                  chunk,
                  final: false,
                  messages: batch,
                  environment,
                })
                chunk++
                batch = []
                size = overhead
              }
              batch.push(message)
              size += bytes
            }
            yield* save({
              _tag: "HistoryReplacementChunk",
              replacementId,
              chunk,
              final: true,
              messages: batch,
              environment,
            })
          }
          stored = messages
          storedEnvironment = environment
          nativeStateReady = true
          promptCommitted = true
          yield* saveNativeState()
          return
        }
        let batch: Array<Schema.Json> = []
        let size =
          new TextEncoder().encode(JSON.stringify(environment)).length + 128
        for (const message of missing) {
          const bytes =
            new TextEncoder().encode(JSON.stringify(message)).length + 1
          if (size + bytes > 480 * 1024 && batch.length > 0) {
            yield* save({
              _tag: "HistoryAppended",
              messages: batch,
              environment,
            })
            stored = [...stored, ...batch]
            batch = []
            size =
              new TextEncoder().encode(JSON.stringify(environment)).length + 128
          }
          batch.push(message)
          size += bytes
        }
        yield* save({ _tag: "HistoryAppended", messages: batch, environment })
        stored = [...stored, ...batch]
        storedEnvironment = environment
        nativeStateReady = true
        promptCommitted = true
        yield* saveNativeState()
      }, historyMutex.withPermits(1))
      const failure = yield* Deferred.make<never, P.CloudError | TurnError>()
      local.setBarrier(Effect.andThen(saveHistory(), authority.beforeAction))
      if (local.modelSpec !== undefined) {
        yield* save({ _tag: "TurnMetadata", model: local.modelSpec })
      }
      const frozenSystem = snapshot.system
      const output = yield* local.agent
        .send({
          prompt: Prompt.fromMessages(messages),
          system:
            local.system ??
            (frozenSystem === null ? undefined : () => frozenSystem),
        })
        .pipe(Effect.provide(local.model))
      const pending = new Set<string>()
      const steering = new Set<Fiber.Fiber<void, never>>()
      const poll = Effect.fnUntraced(function* () {
        const page = yield* authority.controls
        for (const control of page.controls) {
          if (control.acknowledged || pending.has(control.operationId)) continue
          if (control.control._tag === "Stop") {
            return Option.some(control.operationId)
          }
          if (pending.size >= 20) continue
          pending.add(control.operationId)
          const text = control.control.text
          const metadata = control.control.metadata
          const steer = Effect.gen(function* () {
            const prepared =
              local.prepareSteer === undefined
                ? text
                : yield* local.prepareSteer(text, metadata)
            yield* local.agent.steer(prepared)
          })
          const worker = yield* Effect.uninterruptibleMask((restore) =>
            restore(steer).pipe(
              Effect.andThen(local.acceptedSteer?.(metadata) ?? Effect.void),
              Effect.andThen(saveHistory()),
              Effect.andThen(authority.acknowledge(control.operationId)),
              Effect.andThen(
                Effect.sync(() => {
                  pending.delete(control.operationId)
                }),
              ),
            ),
          ).pipe(
            Effect.catch((error) =>
              Effect.asVoid(Deferred.fail(failure, error)),
            ),
            Effect.forkScoped,
          )
          steering.add(worker)
        }
        return Option.none<string>()
      })
      type End =
        | { readonly _tag: "Finished" }
        | { readonly _tag: "Stop"; readonly operationId: string }
      const controls = poll().pipe(
        Effect.repeat({
          schedule: Schedule.spaced("1 second"),
          while: Option.isNone,
        }),
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.never,
            onSome: (operationId) =>
              Effect.succeed<End>({ _tag: "Stop", operationId }),
          }),
        ),
      )
      const end = yield* output.pipe(
        Stream.runForEach(
          Effect.fnUntraced(function* (part) {
            yield* local.observe?.(part) ?? Effect.void
            if (
              part._tag === "HistoryAppended" ||
              part._tag === "HistoryReplaced" ||
              part._tag === "AgentStart" ||
              part._tag === "EnvironmentUpdated"
            ) {
              if (part._tag === "HistoryReplaced") compacted = true
              yield* saveHistory()
            } else if (part._tag === "Usage") {
              yield* save({
                _tag: "Usage",
                usage: {
                  inputTokens: snapshot.usage.inputTokens + part.inputTokens,
                  outputTokens: snapshot.usage.outputTokens + part.outputTokens,
                  cacheRead: snapshot.usage.cacheRead + part.cacheRead,
                  cacheWrite: snapshot.usage.cacheWrite + part.cacheWrite,
                  contextTokens: part.contextTokens,
                },
              })
            }
          }),
        ),
        Effect.catchTag("AgentFinished", (finished) =>
          Effect.sync(() => {
            outcome = { _tag: "Answered", summary: finished.summary }
          }),
        ),
        Effect.catchTag(["AiError", "RetriesExhausted"], () =>
          Effect.sync(() => {
            outcome = { _tag: "Failed", reason: "ModelError" }
          }),
        ),
        Effect.mapError((error) =>
          error._tag === "CloudExecutorError" || error._tag === "LocalTurnError"
            ? error
            : new TurnError({ reason: "Interrupted" }),
        ),
        Effect.as<End>({ _tag: "Finished" }),
        Effect.raceFirst(controls),
        Effect.raceFirst(Deferred.await(failure)),
        Effect.raceFirst(local.failed),
      )
      yield* Effect.forEach(steering, Fiber.interrupt, { discard: true })
      if (yield* Deferred.isDone(failure)) return yield* Deferred.await(failure)
      if (end._tag === "Stop") {
        yield* local.stop
        yield* saveHistory()
        yield* authority.acknowledge(end.operationId)
        const stopped = yield* local.redactOutcome({ _tag: "Stopped" })
        yield* (
          local.ended?.(
            stopped,
            local.agent.history.current.content.filter(
              (message) => !initial.has(message),
            ),
            compacted,
          ) ?? Effect.void
        )
        return stopped
      }
      // A stream ending without AgentFinished is not evidence of a completed turn.
      if (outcome === undefined) {
        return yield* new TurnError({ reason: "Interrupted" })
      }
      yield* saveHistory()
      const redacted = yield* local.redactOutcome(outcome)
      yield* (
        local.ended?.(
          redacted,
          local.agent.history.current.content.filter(
            (message) => !initial.has(message),
          ),
          compacted,
        ) ?? Effect.void
      )
      return redacted
    }, Effect.scoped)
    return TurnExecutor.of({ run })
  }),
)
