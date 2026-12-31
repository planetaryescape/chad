import { resolve } from "node:path"
import { createHash } from "node:crypto"
import * as Agent from "clanka/Agent"
import * as AgentExecutor from "clanka/AgentExecutor"
import type { Task, TaskHandle } from "clanka/AgentTools"
import * as AgentSkills from "clanka/AgentSkills"
import * as McpServers from "clanka/McpServers"
import { CodexAuth } from "clanka/CodexAuth"
import { AntigravityAuth } from "clanka/AntigravityAuth"
import {
  Context,
  DateTime,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  RcMap,
  Redacted,
  Result,
  Schema,
  Schedule,
  Scope,
  Stream,
} from "effect"
import { Prompt, Toolkit } from "effect/ai"
import { type ChatMessage, ChatThread } from "effect/chat"
import { HttpClient } from "effect/http"
import { ChildProcessSpawner } from "effect/process"
import * as Attachments from "../daemon/Attachments.ts"
import { Chats } from "../daemon/Chats.ts"
import * as Format from "../daemon/Format.ts"
import * as Model from "../daemon/Model.ts"
import * as SessionEntity from "../daemon/SessionEntity.ts"
import * as Spawner from "../daemon/Spawner.ts"
import * as Once from "../daemon/Once.ts"
import * as Logger from "../daemon/Logger.ts"
import * as Login from "../daemon/Login.ts"
import * as PublicSession from "../Session.ts"
import * as Plugins from "../daemon/Plugins.ts"
import * as Messages from "../Messages.ts"
import * as Security from "./Security.ts"
import { ActiveExecution } from "./ActiveExecution.ts"
import * as NativeState from "./NativeState.ts"
import type { Progress } from "./Progress.ts"
import { ChatSource } from "../cloud-connectors/Client.ts"
import * as TodoTools from "../plugins/todos/Tools.ts"
import * as NoteTools from "../plugins/todos/NoteTools.ts"
import * as CatalogTools from "../plugins/todos/CatalogTools.ts"
import type * as Skills from "../Skills.ts"
import type { Volume } from "../daemon/Volume.ts"
import type { Config } from "./Config.ts"
import * as Clanka from "./Clanka.ts"
import * as NativeGate from "./NativeGate.ts"
import * as P from "./Protocol.ts"
import type * as W from "./Wire.ts"
import { TurnError, type Authority } from "./TurnExecutor.ts"
import * as Workspace from "./Workspace.ts"
import type * as RemoteChat from "./Chat.ts"

const toolkit = Toolkit.merge(
  TodoTools.tools,
  NoteTools.tools,
  CatalogTools.tools,
)
const handlers = Layer.mergeAll(
  TodoTools.handlers,
  NoteTools.handlers,
  CatalogTools.handlers,
)

export class SessionControl extends Context.Service<
  SessionControl,
  {
    readonly invalidate: (sessionId: string) => Effect.Effect<void, TurnError>
    readonly active: (sessionId: string) => Effect.Effect<boolean>
    readonly activeIds: Effect.Effect<ReadonlyArray<string>>
  }
>()("chad/CloudExecutor/Native/SessionControl") {}

export const layer = (
  config: Config,
  options: {
    readonly volume: Volume
    readonly timezone: () => string
    readonly skills: ReadonlyArray<Skills.Provided>
    readonly persona: string
    readonly safe: boolean
    readonly workspaceEnabled: boolean
    readonly secrets?: ReadonlyArray<string> | undefined
    readonly redaction?: Once.Daemon
    readonly environment?: Readonly<Record<string, string | undefined>>
    readonly taskState?: (
      input: typeof W.TaskStateInput.Type,
    ) => Effect.Effect<typeof W.TaskStateResult.Type, P.CloudError>
    readonly reads?: (
      execution: P.ExecutionRef,
      source: Pick<
        typeof ChatSource.Type,
        "connection" | "platform" | "threadId" | "actorId"
      >,
      beforeAction: Authority["beforeAction"],
    ) => RemoteChat.Reads
    readonly runtime?: () => {
      readonly safe: boolean
      readonly persona: string
      readonly skills: ReadonlyArray<Skills.Provided>
    }
    readonly turn?: (
      execution: P.ExecutionRef,
      snapshot: P.Snapshot,
      directory: string,
      beforeAction: Authority["beforeAction"],
    ) => Effect.Effect<PublicSession.Turn, P.CloudError | TurnError>
    readonly progress?: (
      execution: P.ExecutionRef,
      turn: PublicSession.Turn,
      snapshot: P.Snapshot,
      beforeAction: Authority["beforeAction"],
    ) => Effect.Effect<Progress, TurnError | P.CloudError, Scope.Scope>
    readonly steer?: (
      execution: P.ExecutionRef,
      text: string,
      metadata: Schema.Json | undefined,
      directory: string,
      beforeAction: Authority["beforeAction"],
    ) => Effect.Effect<
      {
        readonly text: string
        readonly message: ChatMessage.ChatMessage | undefined
      },
      P.CloudError | TurnError
    >
  },
) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const models = yield* Model.Models
      const machineScope = yield* Effect.scope
      const world = Context.pick(
        FileSystem.FileSystem,
        Path.Path,
        HttpClient.HttpClient,
        ChildProcessSpawner.ChildProcessSpawner,
      )(
        yield* Effect.context<
          | FileSystem.FileSystem
          | Path.Path
          | HttpClient.HttpClient
          | ChildProcessSpawner.ChildProcessSpawner
        >(),
      )
      const mcp = yield* Effect.serviceOption(McpServers.McpServers)
      const chats = yield* Effect.serviceOption(Chats)
      const codex = yield* Effect.serviceOption(CodexAuth)
      const antigravity = yield* Effect.serviceOption(AntigravityAuth)
      const plugins = yield* Effect.serviceOption(Plugins.Plugins)
      const activeExecution = yield* Effect.serviceOption(ActiveExecution)
      const masks = options.redaction ?? Once.make(Duration.seconds(30))
      const secrets = [
        Redacted.value(config.token),
        ...Security.transportSecrets(options.environment ?? process.env),
        ...(options.secrets ?? []),
      ].filter((secret) => secret.length > 0)
      Security.register(masks, "cloud-executor", config, secrets)
      const scrub = (text: string) => masks.scrub("cloud-executor", text)
      const directoryOf = (id: string) =>
        resolve(
          options.volume.sessions,
          encodeURIComponent(id).replaceAll(".", "%2E"),
        )
      const sessions = yield* RcMap.make({
        capacity: 256,
        idleTimeToLive: "1 minute",
        lookup: Effect.fn("CloudExecutor.Native.session")(function* (
          sessionId: string,
        ) {
          Security.register(masks, sessionId, config, secrets)
          const scrub = (text: string) => masks.scrub(sessionId, text)
          const scope = yield* Scope.fork(yield* Effect.scope)
          let check: Effect.Effect<void> | undefined
          const dispatch = Effect.suspend(() => check ?? Effect.interrupt)
          const native = SessionEntity.nativeExecutor({
            sessionId,
            directory: directoryOf(sessionId),
            home: options.volume.home,
            timezone: options.timezone,
            excludeTools: ["fetch"],
            redactor: () => masks.redactor(sessionId),
          }).pipe(
            Layer.provide(
              NativeGate.handlers(dispatch).pipe(
                Layer.provide(
                  Spawner.layer(
                    sessionId,
                    options.volume.home,
                    options.timezone,
                    () => masks.redactor(sessionId),
                  ),
                ),
              ),
            ),
            Layer.provide(Layer.succeed(Logger.Scrub, scrub)),
            Layer.provide(
              Security.childProcesses(options.environment ?? process.env),
            ),
          )
          const built = yield* Layer.buildWithScope(native, scope)
          return {
            scope,
            executor: Context.get(built, AgentExecutor.AgentExecutor),
            tasks: new Map<string, string>(),
            taskState: {
              initialized: false,
              revision: 0,
              producerIncarnation: "",
            },
            agents: { current: 0 },
            endings: new Array<{
              readonly agent: number
              readonly handle: TaskHandle
              readonly task: Task
            }>(),
            setCheck: (next: Effect.Effect<void> | undefined) => {
              check = next
            },
          }
        }),
      })
      const activeSessions = new Map<string, number>()
      const redactJson = (value: Schema.Json, clean = scrub): Schema.Json => {
        if (typeof value === "string") return clean(value)
        if (value === null || typeof value !== "object") return value
        if (Array.isArray(value))
          return value.map((item) => redactJson(item, clean))
        return Object.fromEntries(
          Object.entries(value).map(([key, item]) => [
            clean(key),
            redactJson(item, clean),
          ]),
        )
      }
      const open = Effect.fn("CloudExecutor.Native.open")(function* (
        execution: P.ExecutionRef,
        snapshot: P.Snapshot,
        authority: Authority,
      ) {
        activeSessions.set(
          execution.sessionId,
          (activeSessions.get(execution.sessionId) ?? 0) + 1,
        )
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            const remaining = (activeSessions.get(execution.sessionId) ?? 1) - 1
            if (remaining === 0) activeSessions.delete(execution.sessionId)
            else activeSessions.set(execution.sessionId, remaining)
          }),
        )
        Security.register(masks, execution.sessionId, config, secrets)
        const scrub = (text: string) => masks.scrub(execution.sessionId, text)
        const directory = directoryOf(execution.sessionId)
        const runtime = options.runtime?.() ?? options
        const imported = yield* NativeState.read(snapshot.nativeState)
        yield* authority.beforeAction
        yield* fs
          .makeDirectory(directory, { recursive: true })
          .pipe(Effect.mapError(() => new TurnError({ reason: "Unavailable" })))
        const gate = yield* NativeGate.make
        gate.setBarrier(authority.beforeAction)
        if (Option.isSome(activeExecution)) {
          yield* activeExecution.value.enter({
            execution,
            authority: { ...authority, beforeAction: gate.check },
          })
        }
        const turn =
          options.turn === undefined
            ? undefined
            : yield* options.turn(execution, snapshot, directory, gate.check)
        const progress =
          turn === undefined || options.progress === undefined
            ? undefined
            : yield* options.progress(execution, turn, snapshot, gate.check)
        let currentTurn = turn
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            currentTurn = undefined
          }),
        )
        const contributions =
          Option.isSome(plugins) && turn !== undefined
            ? plugins.value.tools(
                PublicSession.CurrentSession.of({
                  session: turn.session,
                  turn: Effect.sync(() => Option.fromUndefinedOr(currentTurn)),
                }),
              )
            : undefined
        const session = yield* RcMap.get(sessions, execution.sessionId).pipe(
          Effect.mapError(() => new TurnError({ reason: "Unavailable" })),
        )
        if (!session.taskState.initialized) {
          const baseline = yield* NativeState.readTasks(snapshot.nativeState)
          for (const task of baseline?.tasks ?? [])
            session.tasks.set(task.id, task.kind)
          session.taskState.revision = baseline?.taskRevision ?? 0
          session.taskState.producerIncarnation =
            execution.machine.incarnationId
          session.taskState.initialized = true
        }
        const persistTasks = Effect.fnUntraced(function* () {
          const taskRevision = ++session.taskState.revision
          const tasks = [...session.tasks].map(([id, kind]) => ({ id, kind }))
          if (options.taskState === undefined) return
          yield* options
            .taskState({
              identity: execution.machine,
              sessionId: execution.sessionId,
              taskRevision,
              tasks,
            })
            .pipe(
              Effect.retry({
                times: 3,
                schedule: Schedule.exponential("100 millis"),
                while: (error) =>
                  error.reason === "Transport" ||
                  (error.reason === "Rejected" &&
                    error.status !== undefined &&
                    (error.status === 429 || error.status >= 500)),
              }),
              Effect.timeout("1 minute"),
              Effect.catch(() =>
                Effect.logWarning("Native task state persistence unavailable"),
              ),
              Effect.forkIn(machineScope),
            )
        })
        session.setCheck(gate.check)
        const agentNumber = ++session.agents.current
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => session.setCheck(undefined)),
        )
        const agentScope = yield* Scope.fork(yield* Effect.scope)
        const settings = models.settings()
        const prepared = yield* models.prepare(execution.sessionId, settings)
        const model = yield* Layer.buildWithScope(prepared.layer, agentScope)
        if (Result.isSuccess(settings.main)) {
          const kind = Model.loginOf(settings.main.success)
          if (kind === "codex" && Option.isSome(codex)) {
            const token = yield* codex.value.get.pipe(
              Effect.mapError(() => new TurnError({ reason: "Unavailable" })),
            )
            masks.hide(execution.sessionId, "model-access", token.access)
            masks.hide(execution.sessionId, "model-refresh", token.refresh)
          } else if (kind === "antigravity" && Option.isSome(antigravity)) {
            const token = yield* antigravity.value.get.pipe(
              Effect.mapError(() => new TurnError({ reason: "Unavailable" })),
            )
            masks.hide(execution.sessionId, "model-access", token.access)
            masks.hide(execution.sessionId, "model-refresh", token.refresh)
          }
        }
        const tools = yield* Layer.buildWithScope(
          handlers.pipe(
            Layer.provide(
              Workspace.services(
                config,
                Effect.succeed({
                  execution,
                  authority: { ...authority, beforeAction: gate.check },
                }),
              ),
            ),
          ),
          agentScope,
        )
        let root: string | undefined
        const executor = AgentExecutor.AgentExecutor.of({
          ...session.executor,
          execute: (request) => {
            root ??= request.agentId
            const redactor = masks.redactor(execution.sessionId)
            return Stream.unwrap(
              Effect.as(
                gate.check,
                session.executor.execute({
                  ...request,
                  ...(request.agentId === root
                    ? { agentId: execution.sessionId }
                    : {}),
                  onTask: Effect.fnUntraced(function* (task: TaskHandle) {
                    session.tasks.set(task.id, task.kind)
                    yield* persistTasks()
                    const keep = yield* Scope.fork(machineScope)
                    yield* RcMap.get(sessions, execution.sessionId).pipe(
                      Scope.provide(keep),
                      Effect.catch(() =>
                        gate.fail(new TurnError({ reason: "Unavailable" })),
                      ),
                    )
                    yield* task.await.pipe(
                      Effect.tap((ended) =>
                        Effect.sync(() => {
                          session.endings.push({
                            agent: agentNumber,
                            handle: task,
                            task: ended,
                          })
                        }),
                      ),
                      Effect.ensuring(
                        Effect.andThen(
                          Effect.gen(function* () {
                            session.tasks.delete(task.id)
                            yield* persistTasks()
                          }),
                          Scope.close(keep, Exit.void),
                        ),
                      ),
                      Effect.forkIn(machineScope),
                    )
                    yield* request.onTask?.(task) ?? Effect.void
                  }),
                }),
              ),
            ).pipe(
              Stream.map(redactor.push),
              Stream.concat(Stream.sync(redactor.end)),
              Stream.filter((chunk) => chunk !== ""),
            )
          },
          executeUnsafe: (request) =>
            Effect.andThen(
              gate.check,
              session.executor.executeUnsafe(request),
            ).pipe(Effect.map((value) => redactJson(value, scrub))),
        })
        const guardedMcp = Option.map(mcp, (servers) =>
          McpServers.McpServers.of({
            ...servers,
            handlers: (onImage) =>
              Object.fromEntries(
                Object.entries(servers.handlers(onImage)).map(
                  ([name, handler]) => [
                    name,
                    (params: unknown) =>
                      Effect.andThen(gate.check, handler(params)).pipe(
                        Effect.flatMap((result) =>
                          Schema.decodeUnknownEffect(Schema.Json)(result),
                        ),
                        Effect.map((result) => redactJson(result, scrub)),
                        Effect.mapError((error) =>
                          typeof error === "string"
                            ? scrub(error)
                            : "Cloud MCP result unavailable",
                        ),
                      ),
                  ],
                ),
              ),
          }),
        )
        const offered =
          options.workspaceEnabled && Option.isNone(plugins)
            ? toolkit
            : Toolkit.empty
        const loopTools =
          contributions === undefined
            ? offered
            : Toolkit.merge(offered, contributions.toolkit)
        const made = yield* SessionEntity.makeNativeAgent({
          loopTools,
          skills: runtime.skills.map(
            (skill) => new AgentSkills.ProvidedSkill(skill),
          ),
        }).pipe(
          Effect.provide(tools),
          Effect.provide(
            contributions === undefined
              ? Context.empty()
              : NativeGate.toolContext(
                  contributions.toolkit,
                  contributions.context,
                  gate.check,
                ),
          ),
          Effect.provideService(AgentExecutor.AgentExecutor, executor),
          Effect.provideService(Logger.Scrub, scrub),
          Scope.provide(agentScope),
          (effect) =>
            Option.isSome(guardedMcp)
              ? Effect.provideService(
                  effect,
                  McpServers.McpServers,
                  guardedMcp.value,
                )
              : effect,
        )
        const agent = Agent.Agent.of({
          ...made,
          send: (request) => made.send(request).pipe(Scope.provide(agentScope)),
        })
        let prompt: Clanka.PreparedSession["prompt"]
        const sourceOption = Schema.decodeUnknownOption(ChatSource)(
          snapshot.metadata,
        )
        const readChat = Effect.fnUntraced(function* (
          source: typeof ChatSource.Type,
        ) {
          if (options.reads !== undefined)
            return options.reads(execution, source, gate.check)
          if (Option.isNone(chats))
            return yield* new TurnError({ reason: "Unavailable" })
          return yield* chats.value.get(source.connection)
        })
        if (!snapshot.promptHeld && Option.isSome(sourceOption)) {
          const source = sourceOption.value
          if (source.attachments.length > 0) {
            const chat = yield* readChat(source)
            const format = Option.isSome(chats)
              ? yield* chats.value.format(source.connection)
              : Format.discord
            yield* authority.beforeAction
            const message = yield* chat
              .fetchMessage(
                ChatThread.make(source.platform, source.threadId),
                source.messageId,
              )
              .pipe(
                Effect.mapError(() => new TurnError({ reason: "Unavailable" })),
              )
            if (message.author.id !== source.actorId)
              return yield* new TurnError({ reason: "InvalidHistory" })
            const read = yield* Attachments.read({
              chat,
              format,
              message: { ...message, text: snapshot.prompt },
              attachments: source.attachments,
              directory,
              asImages: true,
            })
            prompt = Attachments.prompt(read)
          }
        }
        const prefix: Array<Prompt.Message> = []
        const completed = session.endings.filter(
          (entry) => entry.agent < agentNumber,
        )
        const notices: Array<string> = []
        for (const entry of completed) {
          session.endings.splice(session.endings.indexOf(entry), 1)
          if (yield* entry.handle.claim)
            notices.push(Messages.taskEnded(entry.task))
        }
        if (notices.length > 0)
          prefix.push(
            Prompt.userMessage({
              content: [
                Prompt.textPart({ text: Messages.environmentUpdate(notices) }),
              ],
            }),
          )
        const previousChunks = new Map(Object.entries(imported?.chunks ?? {}))
        let currentChunks = previousChunks
        if (Option.isSome(plugins) && turn !== undefined) {
          yield* authority.beforeAction
          const chunks = yield* plugins.value.chunks(turn.session)
          if (imported === undefined) {
            currentChunks = new Map(
              [...chunks].filter(
                (entry): entry is [string, string] =>
                  entry[1] !== undefined && entry[1] !== "",
              ),
            )
            for (const [name, text] of chunks) {
              if (text !== undefined && text !== "")
                prefix.push(
                  Prompt.userMessage({
                    content: [
                      Prompt.textPart({
                        text: Messages.pluginContext(name, text),
                      }),
                    ],
                  }),
                )
            }
          } else {
            const next = new Map<string, string>()
            for (const [name, text] of chunks) {
              const value = text ?? previousChunks.get(name)
              if (value !== undefined && value !== "") next.set(name, value)
            }
            const changes = [
              ...[...next]
                .filter(([name, text]) => previousChunks.get(name) !== text)
                .map(([plugin, text]) => ({ plugin, text })),
              ...[...previousChunks.keys()]
                .filter((name) => !next.has(name))
                .map((plugin) => ({ plugin, text: undefined })),
            ].sort((left, right) => {
              if (left.plugin === right.plugin) return 0
              return left.plugin < right.plugin ? -1 : 1
            })
            currentChunks = next
            if (changes.length > 0)
              prefix.push(
                Prompt.userMessage({
                  content: [
                    Prompt.textPart({
                      text: Messages.environmentUpdate([
                        Messages.chunksChanged(changes),
                      ]),
                    }),
                  ],
                }),
              )
          }
          if (!snapshot.promptHeld) {
            for (const { plugin, text } of yield* plugins.value.beforeTurn(
              turn,
            )) {
              prefix.push(
                Prompt.userMessage({
                  content: [
                    Prompt.textPart({
                      text: Messages.pluginContext(plugin, text),
                    }),
                  ],
                }),
              )
            }
          }
        }
        if (
          snapshot.history.length === 0 &&
          !snapshot.promptHeld &&
          Option.isSome(sourceOption) &&
          (options.reads !== undefined || Option.isSome(chats))
        ) {
          const source = sourceOption.value
          const chat = yield* readChat(source)
          yield* authority.beforeAction
          const opener = yield* chat
            .opener(ChatThread.make(source.platform, source.threadId))
            .pipe(Effect.orElseSucceed(() => Option.none()))
          if (
            Option.isSome(opener) &&
            opener.value.id !== source.messageId &&
            opener.value.text !== ""
          )
            prefix.push(
              Prompt.userMessage({
                content: [
                  Prompt.textPart({
                    text: scrub(Messages.threadOpener(opener.value.text)),
                  }),
                ],
              }),
            )
        }
        let frozen = snapshot.system ?? undefined
        let fingerprint = imported?.fingerprint ?? null
        let lastMessage =
          turn?.origin._tag === "Message" ? turn.origin.message : undefined
        let lastSource: Schema.Json | undefined = Option.isSome(sourceOption)
          ? sourceOption.value
          : imported?.targetChatSource
        const later = (message: ChatMessage.ChatMessage) => {
          if (lastMessage === undefined) return true
          const left = DateTime.toEpochMillis(message.timestamp)
          const right = DateTime.toEpochMillis(lastMessage.timestamp)
          return (
            left > right ||
            (left === right &&
              (message.id.length > lastMessage.id.length ||
                (message.id.length === lastMessage.id.length &&
                  message.id > lastMessage.id)))
          )
        }
        const steers: Array<ChatMessage.ChatMessage> = []
        const preparedSteers = new Map<
          string | undefined,
          ChatMessage.ChatMessage
        >()
        return {
          ...(progress === undefined
            ? {}
            : {
                observe: progress.observe,
                removeProgress: progress.remove,
              }),
          agent,
          model: Context.add(
            Context.add(model, Agent.ConversationMode, true),
            Login.Unattended,
            true,
          ),
          prompt,
          prefix,
          publicTurn: turn,
          stateDraft: () => ({
            chunks: Object.fromEntries(currentChunks),
            generation:
              (imported?.generation ?? 0) +
              (currentChunks.size !== previousChunks.size ||
              [...currentChunks].some(
                ([name, text]) => previousChunks.get(name) !== text,
              ) ||
              fingerprint !== (imported?.fingerprint ?? null)
                ? 1
                : 0),
            fingerprint,
            tasks: [...session.tasks].map(([id, kind]) => ({ id, kind })),
            taskRevision: session.taskState.revision,
            producerIncarnation: session.taskState.producerIncarnation,
            lastMessage,
            lastSource,
          }),
          prepareSteer: Effect.fnUntraced(function* (
            text: string,
            metadata: Schema.Json | undefined,
          ) {
            if (options.steer === undefined) return text
            yield* gate.check
            const prepared = yield* options.steer(
              execution,
              text,
              metadata,
              directory,
              gate.check,
            )
            if (prepared.message !== undefined)
              preparedSteers.set(JSON.stringify(metadata), prepared.message)
            return prepared.text
          }),
          acceptedSteer: (metadata: Schema.Json | undefined) =>
            Effect.sync(() => {
              const key = JSON.stringify(metadata)
              const message = preparedSteers.get(key)
              if (message !== undefined) {
                steers.push(message)
                if (later(message)) {
                  lastMessage = message
                  lastSource = metadata
                }
                preparedSteers.delete(key)
              }
            }),
          system: (instructions) => {
            const rendered = SessionEntity.system(
              instructions,
              runtime.safe,
              runtime.persona,
            )
            const nextFingerprint = createHash("sha256")
              .update(rendered)
              .digest("hex")
            if (
              frozen === undefined ||
              (fingerprint !== null && fingerprint !== nextFingerprint)
            ) {
              const folded = [...previousChunks]
                .sort(([left], [right]) => {
                  if (left === right) return 0
                  return left < right ? -1 : 1
                })
                .map(([name, text]) => `\n## ${name}\n\n${text}\n`)
                .join("")
              frozen = rendered + folded
              fingerprint = nextFingerprint
            }
            return frozen
          },
          frozenSystem: () => frozen,
          modelSpec: Model.text(settings),
          ended: Effect.fnUntraced(function* (
            outcome: P.Outcome,
            appended: ReadonlyArray<Prompt.Message>,
            compacted: boolean,
          ) {
            if (Option.isNone(plugins) || turn === undefined) return
            const encoded = yield* Schema.encodeEffect(
              Schema.Array(Schema.toCodecJson(Prompt.Message)),
            )(appended).pipe(
              Effect.mapError(
                () => new TurnError({ reason: "InvalidHistory" }),
              ),
            )
            const clean = yield* Schema.decodeUnknownEffect(
              Schema.Array(Schema.toCodecJson(Prompt.Message)),
            )(redactJson(encoded, scrub)).pipe(
              Effect.mapError(
                () => new TurnError({ reason: "InvalidHistory" }),
              ),
            )
            let publicOutcome: PublicSession.Outcome
            if (outcome._tag === "Answered")
              publicOutcome = { _tag: "Answered", text: outcome.summary }
            else if (outcome._tag === "Stopped")
              publicOutcome = { _tag: "Stopped" }
            else
              publicOutcome = {
                _tag: "Failed",
                reason: { _tag: "Internal", message: outcome.reason },
              }
            yield* plugins.value.afterTurn({
              turn,
              steers,
              outcome: publicOutcome,
              appended: clean,
            })
            if (compacted)
              yield* plugins.value
                .onSession({ _tag: "Compacted", session: turn.session })
                .pipe(Effect.flatten)
          }),
          setBarrier: gate.setBarrier,
          failed: gate.failed,
          stop: Scope.close(agentScope, Exit.void).pipe(
            Effect.andThen(Scope.close(session.scope, Exit.void)),
            Effect.andThen(RcMap.invalidate(sessions, execution.sessionId)),
            Effect.asVoid,
          ),
          redact: (event: P.Event) =>
            Schema.decodeUnknownEffect(P.Event)(redactJson(event, scrub)).pipe(
              Effect.mapError(
                () => new TurnError({ reason: "InvalidHistory" }),
              ),
            ),
          redactOutcome: (outcome: P.Outcome) =>
            Schema.decodeUnknownEffect(P.Outcome)(
              redactJson(outcome, scrub),
            ).pipe(
              Effect.mapError(
                () => new TurnError({ reason: "InvalidHistory" }),
              ),
            ),
        } satisfies Clanka.PreparedSession
      }, Effect.provideContext(world))
      const invalidate = Effect.fnUntraced(
        function* (sessionId: string) {
          const cached = yield* RcMap.getOption(sessions, sessionId).pipe(
            Effect.mapError(() => new TurnError({ reason: "Unavailable" })),
          )
          if (Option.isSome(cached)) {
            cached.value.setCheck(undefined)
            yield* Scope.close(cached.value.scope, Exit.void)
          }
        },
        (effect, sessionId) =>
          effect.pipe(
            Effect.scoped,
            Effect.ensuring(RcMap.invalidate(sessions, sessionId)),
            Effect.uninterruptible,
          ),
      )
      return Context.make(Clanka.LocalSession, { open }).pipe(
        Context.add(SessionControl, {
          invalidate,
          active: (sessionId) =>
            Effect.sync(() => activeSessions.has(sessionId)),
          activeIds: Effect.sync(() => [...activeSessions.keys()]),
        }),
      )
    }),
  )
