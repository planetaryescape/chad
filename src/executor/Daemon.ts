import { createHash } from "node:crypto"
import { join } from "node:path"
import { CodexAuth } from "clanka/CodexAuth"
import { AntigravityAuth } from "clanka/AntigravityAuth"
import { DeviceCodeHandler } from "clanka/DeviceCodeHandler"
import * as McpServers from "clanka/McpServers"
import {
  Context,
  DateTime,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Option,
  Result,
  Schema,
  Scope,
} from "effect"
import {
  Chat,
  ChatEvent,
  ChatHandler,
  ChatMarkdown,
  ChatThread,
} from "effect/chat"
import { KeyValueStore } from "effect/persistence"
import * as PublicSession from "../Session.ts"
import type { Turns } from "../Turns.ts"
import * as Connections from "../Connections.ts"
import * as ModelSpec from "../ModelSpec.ts"
import * as TokenStore from "../TokenStore.ts"
import * as Repo from "../Repo.ts"
import * as SafeMode from "../SafeMode.ts"
import * as Settings from "../Settings.ts"
import * as Skills from "../Skills.ts"
import * as Timezone from "../Timezone.ts"
import * as Connector from "../cloud-connectors/Client.ts"
import * as ShardStore from "../cloud-connectors/ShardStore.ts"
import * as Chats from "../daemon/Chats.ts"
import * as Discord from "../daemon/Discord.ts"
import * as Notices from "../daemon/Notices.ts"
import * as Persona from "../daemon/Persona.ts"
import * as Login from "../daemon/Login.ts"
import * as AntigravityLogin from "../daemon/AntigravityLogin.ts"
import * as Model from "../daemon/Model.ts"
import * as Logger from "../daemon/Logger.ts"
import * as Once from "../daemon/Once.ts"
import * as Mcp from "../daemon/Mcp.ts"
import * as McpOAuth from "../daemon/McpOAuth.ts"
import * as Fill from "../daemon/Fill.ts"
import * as Plugins from "../daemon/Plugins.ts"
import * as PluginSettings from "../daemon/PluginSettings.ts"
import * as PluginTurns from "../daemon/PluginTurns.ts"
import * as Loader from "../daemon/Loader.ts"
import * as Packages from "../daemon/Packages.ts"
import type * as Apply from "../daemon/Apply.ts"
import type { Connection } from "../daemon/Connection.ts"
import { CloudError } from "./Protocol.ts"
import * as Runtime from "./Runtime.ts"
import * as LocalSessionLive from "./LocalSessionLive.ts"
import * as Progress from "./Progress.ts"
import * as ReceiptFeedback from "./ReceiptFeedback.ts"
import * as Clanka from "./Clanka.ts"
import * as Machine from "./Machine.ts"
import * as WireClient from "./WireClient.ts"
import * as Wire from "./Wire.ts"
import * as CloudState from "./CloudState.ts"
import * as Client from "./Client.ts"
import * as Executor from "./Executor.ts"
import * as Readiness from "./Readiness.ts"
import * as RemoteNotices from "./Notices.ts"
import * as PluginKV from "./PluginKV.ts"
import * as RemoteTimers from "./Timers.ts"
import * as ActiveExecution from "./ActiveExecution.ts"
import * as Workspace from "./Workspace.ts"
import { TurnError } from "./TurnExecutor.ts"
import * as Security from "./Security.ts"
import * as RemoteActivity from "./Activity.ts"
import * as RemotePluginTurns from "./PluginTurns.ts"
import * as Admin from "./Admin.ts"
import * as Interactions from "./Interactions.ts"
import * as Commands from "./Commands.ts"
import * as Native from "./Native.ts"
import * as CommandState from "./CommandState.ts"
import * as CronKV from "./CronKV.ts"
import * as Reset from "./Reset.ts"
import * as ResetControl from "./ResetControl.ts"

type InteractionPorts = Effect.Success<ReturnType<typeof Commands.make>>
type ResetHandler = NonNullable<
  Parameters<typeof LocalSessionLive.prepareTurn>[0]["reset"]
>
type InteractionFactory = (
  connection: Chats.Live,
) => Effect.Effect<InteractionPorts>

const Designation = Schema.Struct({
  workspaceId: Schema.NonEmptyString,
  connections: Schema.Array(Schema.NonEmptyString),
})
const TimerTarget = LocalSessionLive.TimerTarget

export const designation = Effect.fnUntraced(function* (
  variables: Readonly<Record<string, string | undefined>>,
) {
  const names = variables["CHAD_CLOUD_CONNECTOR_CONNECTIONS"]
  return yield* Schema.decodeUnknownEffect(Designation)({
    workspaceId: variables["CHAD_CLOUD_WORKSPACE_ID"],
    connections:
      names === undefined || names.trim() === ""
        ? []
        : names.split(",").map((name) => name.trim()),
  }).pipe(
    Effect.mapError(
      () =>
        new CloudError({
          operation: "connector-config",
          reason: "InvalidInput",
        }),
    ),
  )
})

export const ingress = (
  workspaceId: string,
  connection: Chats.Live,
  client: Connector.Client["Service"],
  arrived: (
    destination: Notices.Destination & { readonly direct: boolean },
  ) => Effect.Effect<void> = () => Effect.void,
  before?: (
    event: Extract<ChatEvent.ChatEvent, { readonly _tag: "MessageCreated" }>,
    text: string,
  ) => Effect.Effect<boolean, ChatHandler.NotAccepted>,
  feedback?: ReceiptFeedback.Feedback,
  wake: () => Effect.Effect<void> = () => Effect.void,
) =>
  ChatHandler.layer(
    Effect.fnUntraced(function* (event: ChatEvent.ChatEvent) {
      if (event._tag !== "MessageCreated") return
      const message = event.message
      if (
        !connection.current() ||
        message.author.isSelf ||
        message.author.isBot ||
        !connection.owners().includes(message.author.id) ||
        event.thread.platform !== "discord"
      )
        return
      if (
        event.kind !== "direct" &&
        event.kind !== "thread" &&
        !connection.channels().includes(event.thread.id) &&
        !message.mentions.some((mention) => mention.isSelf)
      )
        return
      let text = message.text
      for (const mention of message.mentions
        .filter((mention) => mention.isSelf)
        .toSorted((a, b) => b.start - a.start)) {
        text = text.slice(0, mention.start) + text.slice(mention.end)
      }
      text = text.trim()
      if (before !== undefined && (yield* before(event, text))) {
        yield* arrived({
          connection: connection.name,
          thread: ChatThread.toString(event.thread),
          direct: event.kind === "direct",
        })
        return
      }
      const word = text.split(/\s+/)[0]?.toLowerCase()
      let command: "stop" | "reset" | undefined
      if (word === "/stop") command = "stop"
      if (word === "/new") command = "reset"
      if (
        text === "" &&
        message.attachments.length === 0 &&
        command === undefined
      )
        return
      const receiving =
        command === undefined
          ? (feedback?.received({
              _tag: "ChatSource",
              version: 1,
              connection: connection.name,
              platform: "discord",
              actorId: message.author.id,
              threadId: event.thread.id,
              messageId: message.id,
              attachments: message.attachments.map(
                (attachment) => attachment.id,
              ),
            }) ?? Effect.void)
          : Effect.void
      const [, accepted] = yield* Effect.all(
        [
          receiving,
          client
            .ingest({
              workspaceId,
              connectionId: connection.name,
              actorId: message.author.id,
              threadId: event.thread.id,
              messageId: message.id,
              text,
              platform: "discord",
              attachments: message.attachments.map(
                (attachment) => attachment.id,
              ),
              ...(command === undefined ? {} : { command }),
            })
            .pipe(
              Effect.tap((accepted) =>
                accepted._tag === "Admitted" ? wake() : Effect.void,
              ),
              Effect.tapError(() =>
                command === undefined
                  ? (feedback?.uncertain(message.id) ?? Effect.void)
                  : Effect.void,
              ),
              Effect.mapError(() => new ChatHandler.NotAccepted({})),
            ),
        ],
        { concurrency: "unbounded" },
      )
      if (command === undefined && feedback !== undefined) {
        if (accepted._tag === "Admitted") yield* feedback.queued(message.id)
        else yield* feedback.discard(message.id)
      }
      yield* arrived({
        connection: connection.name,
        thread: ChatThread.toString(event.thread),
        direct: event.kind === "direct",
      })
    }),
  )

export const interactions = (
  connection: Chats.Live,
  host: Deferred.Deferred<Plugins.Plugins["Service"]>,
  factory: Deferred.Deferred<InteractionFactory>,
  once: Once.Daemon,
) => {
  const ports = Deferred.await(factory).pipe(
    Effect.flatMap((make) => make(connection)),
  )
  return Interactions.layer({
    connection,
    plugins: Deferred.await(host),
    once,
    commands: {
      stop: (event) =>
        ports.pipe(Effect.flatMap((ports) => ports.commands.stop(event))),
      new: (event) =>
        ports.pipe(Effect.flatMap((ports) => ports.commands.new(event))),
      status: (event) =>
        ports.pipe(Effect.flatMap((ports) => ports.commands.status(event))),
      model: (event) =>
        ports.pipe(Effect.flatMap((ports) => ports.commands.model(event))),
      safe: (event) =>
        ports.pipe(Effect.flatMap((ports) => ports.commands.safe(event))),
      mention: (event) =>
        ports.pipe(Effect.flatMap((ports) => ports.commands.mention(event))),
    },
    native: {
      secretOpen: (event) =>
        ports.pipe(Effect.flatMap((ports) => ports.native.secretOpen(event))),
      stop: (event) =>
        ports.pipe(Effect.flatMap((ports) => ports.native.stop(event))),
      secret: (event) =>
        ports.pipe(Effect.flatMap((ports) => ports.native.secret(event))),
      mcpBegin: (event) =>
        ports.pipe(Effect.flatMap((ports) => ports.native.mcpBegin(event))),
      mcpFinish: (event) =>
        ports.pipe(Effect.flatMap((ports) => ports.native.mcpFinish(event))),
    },
  })
}

export const authorizedChat = LocalSessionLive.authorizedChat
export const readSteer = LocalSessionLive.readSteer

export const run = Effect.fn("CloudExecutor.Daemon.run")(function* (
  options: Parameters<typeof Runtime.run>[0],
) {
  options.state.backend = "cloud"
  const designated = yield* designation(options.environment.variables)
  const stored = yield* Connections.read(options.volume.data)
  const selected = stored.filter((entry) => entry.kind === "discord")
  if (
    designated.connections.some(
      (name) => !selected.some((entry) => entry.name === name),
    )
  ) {
    return yield* new CloudError({
      operation: "connector-config",
      reason: "InvalidInput",
    })
  }
  const context = yield* Layer.build(Connector.layer(options.config))
  const client = Context.get(context, Connector.Client)
  const redaction = Once.make(options.inputs.timings.onceWait)
  const host = yield* Deferred.make<Plugins.Plugins["Service"]>()
  const handlers = yield* Deferred.make<InteractionFactory>()
  Security.register(redaction, "cloud-executor", options.config, [
    ...Security.transportSecrets(options.environment.variables),
    ...selected.flatMap((connection) =>
      connection.token === undefined ? [] : [connection.token],
    ),
  ])
  const arrivals: {
    wake: Effect.Effect<void>
    arrived: (
      destination: Notices.Destination & { readonly direct: boolean },
    ) => Effect.Effect<void>
  } = { arrived: () => Effect.void, wake: Effect.void }
  let feedback: ReceiptFeedback.Feedback | undefined
  const running = yield* Chats.make((connection, live) => {
    if (!designated.connections.includes(connection.name))
      return Discord.adapter(connection)
    return Discord.layerWithState(
      connection,
      ShardStore.shardStateLayer(designated.workspaceId, connection.name).pipe(
        Layer.provide(Layer.succeedContext(context)),
        Layer.orDie,
      ),
      { catchUp: false },
    ).pipe(
      Layer.provide([
        ingress(
          designated.workspaceId,
          live,
          client,
          (destination) => arrivals.arrived(destination),
          (event, text) =>
            Deferred.await(handlers).pipe(
              Effect.flatMap((make) => make(live)),
              Effect.flatMap((ports) => ports.text(event, text)),
              Effect.mapError(() => new ChatHandler.NotAccepted({})),
            ),
          feedback,
          () => arrivals.wake,
        ),
        interactions(live, host, handlers, redaction),
      ]),
    )
  })
  feedback = yield* ReceiptFeedback.make({
    chats: running.chats,
    connections: running.list,
    retention: options.inputs.timings.receiptRetention,
    deadline: options.inputs.timings.receiptDeadline,
  })
  yield* running.set(selected)
  return yield* runMachine(options, {
    workspaceId: designated.workspaceId,
    client,
    chats: running.chats,
    connections: running.list,
    validate: (connections) => {
      const invalid = connections.find(
        (connection) =>
          designated.connections.includes(connection.name) &&
          connection.kind !== "discord",
      )
      return invalid === undefined
        ? Effect.void
        : Effect.fail(
            new Connections.Rejected({
              reason: "malformed",
              subject: invalid.name,
              detail: "",
            }),
          )
    },
    set: Effect.fnUntraced(function* (connections: ReadonlyArray<Connection>) {
      const selected = connections.filter(
        (connection) => connection.kind === "discord",
      )
      Security.register(
        redaction,
        "cloud-executor",
        options.config,
        selected.flatMap((connection) =>
          connection.token === undefined ? [] : [connection.token],
        ),
      )
      yield* running.set(selected)
    }, Effect.provide(options.world)),
    redaction,
    host,
    handlers,
    arrivals,
    feedback,
  })
})

const runMachine = Effect.fn("CloudExecutor.Daemon.machine")(function* (
  options: Parameters<typeof Runtime.run>[0],
  connector?: {
    readonly workspaceId: string
    readonly client: Connector.Client["Service"]
    readonly chats: Chats.Chats["Service"]
    readonly connections: () => ReadonlyArray<Connection>
    readonly validate: (
      connections: ReadonlyArray<Connection>,
    ) => Effect.Effect<void, Connections.Rejected>
    readonly set: (
      connections: ReadonlyArray<Connection>,
    ) => Effect.Effect<void>
    readonly redaction: Once.Daemon
    readonly host: Deferred.Deferred<Plugins.Plugins["Service"]>
    readonly handlers: Deferred.Deferred<InteractionFactory>
    readonly feedback: ReceiptFeedback.Feedback
    readonly arrivals: {
      wake: Effect.Effect<void>
      arrived: (
        destination: Notices.Destination & { readonly direct: boolean },
      ) => Effect.Effect<void>
    }
  },
) {
  const { config, inputs, environment, volume, state } = options
  const daemonScope = yield* Effect.scope
  const processContext = yield* Layer.build(
    Security.childProcesses(environment.variables).pipe(
      Layer.provide(Layer.succeedContext(options.world)),
    ),
  )
  const world = Context.merge(
    Context.omit(Scope.Scope)(options.world),
    processContext,
  )
  const nativeEnvironment = Security.nativeEnvironment(environment.variables)
  const fs = yield* FileSystem.FileSystem
  const tokens = yield* Layer.build(TokenStore.layer(volume.data)).pipe(
    Effect.provide(world),
  )
  const authentication = Context.merge(world, tokens)
  const login = yield* Login.make({
    timeout: inputs.timings.modelLogin,
    announce: () => Effect.undefined,
    loggedIn: Effect.void,
  }).pipe(Effect.provide(authentication))
  const antigravity = yield* AntigravityLogin.make({
    timeout: inputs.timings.modelLogin,
    listing: inputs.timings.modelTrial,
    signedIn: Effect.void,
  }).pipe(Effect.provide(authentication))
  const requirements = Context.mergeAll(
    authentication,
    Context.make(CodexAuth, login.auth),
    Context.make(AntigravityAuth, antigravity.auth),
    Context.make(DeviceCodeHandler, Login.otherLogins),
    Context.make(Login.Unattended, true),
    Context.make(ModelSpec.ClaudeRuntime, inputs.claude),
  )
  const settings = yield* Model.read(volume.data, environment).pipe(
    Effect.provide(world),
  )
  const models = Model.make({
    initial: settings,
    data: volume.data,
    inputs: environment,
    requirements,
    deadline: inputs.timings.modelTrial,
    changed: Effect.void,
  })
  yield* Deferred.succeed(state.account, {
    login,
    antigravity,
    models,
    model: () => {
      const current = models.settings()
      return {
        spec: Model.text(current),
        login: Result.isSuccess(current.main)
          ? Model.loginOf(current.main.success)
          : undefined,
      }
    },
    stored: (kind) =>
      TokenStore.stored(volume.data, kind).pipe(Effect.provide(world)),
  })
  const applied = yield* Repo.prepare(volume.repo, {
    starters: inputs.starters,
  }).pipe(Effect.option, Effect.provide(world))
  const tree = Option.isSome(applied) ? applied.value.directory : undefined
  const safe = yield* SafeMode.read(volume.data, environment.safeMode)
  const file = tree === undefined ? undefined : yield* Settings.read(tree)
  const parsed =
    file?._tag === "Text" ? Settings.lenient(file.text).file : Settings.empty
  const workspaceEnabled =
    (inputs.plugins?.some((entry) => entry.name === "todos") ?? false) &&
    !Settings.off(parsed, safe !== "off").has("todos")
  const persona = yield* Persona.read(safe === "off" ? tree : undefined)
  const bundled = yield* Skills.scan(inputs.skills)
  const repo = yield* Skills.scan(
    safe === "off" && tree !== undefined ? join(tree, "skills") : undefined,
  )
  const skills = Skills.provided({
    bundled,
    repo,
    bundledDirectory: inputs.skills ?? "",
    repoDirectory: volume.repo,
  })
  let zone = (yield* Timezone.read(volume.data, environment.tz)).zone
  const sources = new Map<string, typeof TimerTarget.Type>()
  const timerStores = new Map<string, KeyValueStore.KeyValueStore>()
  const resetHandler = yield* Deferred.make<ResetHandler>()
  const redaction = connector?.redaction ?? Once.make(inputs.timings.onceWait)
  const secrets = [
    environment.openaiApiKey,
    ...[
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
    ].map((name) => environment.variables[name]),
    ...(connector?.connections().map((connection) => connection.token) ?? []),
    ...Security.transportSecrets(environment.variables),
  ].filter((value): value is string => value !== undefined)
  Security.register(redaction, "cloud-executor", config, secrets)
  const activeContext = yield* Layer.build(ActiveExecution.layer)
  const active = Context.get(activeContext, ActiveExecution.ActiveExecution)
  let host: Plugins.Plugins["Service"] | undefined
  let repository: Apply.Commands | undefined
  let servers: McpServers.McpServers["Service"] | undefined
  let commandMcp: Pick<Mcp.Mcp, "login"> | undefined
  let deliverNotice: RemoteNotices.Send | undefined
  if (connector !== undefined) {
    const notices = yield* RemoteNotices.make({
      config,
      workspaceId: connector.workspaceId,
      connections: () => connector.connections().map((entry) => entry.name),
      destination: undefined,
      redact: (text) => redaction.scrub("cloud-executor", text),
      post: Notices.post(connector.chats, connector.connections),
      direct: Notices.directMessage(connector.chats, connector.connections),
    })
    deliverNotice = notices.send
    connector.arrivals.arrived = notices.service.arrived
    state.problems.push(notices.service.problems)
    const workspace = yield* Workspace.plugin(config).pipe(
      Effect.provide(activeContext),
    )
    const mcp = yield* Mcp.make({
      scope: yield* Scope.fork(yield* Effect.scope),
      lookup: Security.nativeLookup(
        PluginSettings.lookup(volume.data, nativeEnvironment, fs),
      ),
      home: environment.installs["HOME"] ?? volume.home,
      oauth: yield* McpOAuth.make({
        data: volume.data,
        timeout: inputs.timings.mcpLogin,
      }).pipe(Effect.provide(world)),
      hidden: redaction.filled,
    }).pipe(Effect.provide(world))
    if (safe === "off" && tree !== undefined) {
      mcp.set(yield* Mcp.atBoot(tree, notices.service))
      if ((mcp.file()?.size ?? 0) > 0) yield* mcp.start
    }
    servers = mcp.servers
    commandMcp = mcp
    state.mcp = mcp.report
    state.open = mcp.open
    const scrubBuildError = PluginSettings.scrubBuildError(
      volume.data,
      environment.variables,
      fs,
    )
    const scrubLoadError: Loader.Scrub = (directory, message) =>
      Settings.read(directory).pipe(
        Effect.flatMap((read) =>
          scrubBuildError(
            read._tag === "Text" ? Settings.lenient(read.text).file : undefined,
            message,
          ),
        ),
      )
    const packages = Packages.make({
      repo: volume.repo,
      cache: environment.npmCache ?? join(volume.data, "cache/npm"),
      deadline: inputs.timings.packageInstall,
      stop: inputs.timings.packageStop,
    })
    const bundledNames = new Set(
      (inputs.plugins ?? []).map((entry) => entry.name),
    )
    const fromRepo =
      safe !== "off" || tree === undefined
        ? { loaded: [], skipped: [] }
        : yield* Effect.gen(function* () {
            const ready = yield* packages.ready(tree).pipe(
              Effect.map(({ hash }) => ({ hash, missing: undefined })),
              Effect.catchTag("PackagesError", (error) =>
                Effect.succeed({ hash: undefined, missing: error.message }),
              ),
            )
            if (ready.missing === undefined) yield* packages.prune(ready.hash)
            return yield* Loader.load(
              tree,
              bundledNames,
              scrubLoadError,
              ready.missing,
            )
          }).pipe(Effect.provide(world))
    const appliedSettings = yield* PluginSettings.atBoot({
      tree,
      known: new Set([
        ...bundledNames,
        ...fromRepo.loaded.map((entry) => entry.name),
        ...fromRepo.skipped.map((entry) => entry.name),
      ]),
      safe: safe !== "off",
      notices: notices.service,
    })
    const nativeBundled = (inputs.plugins ?? []).map((entry) =>
      entry.name === "todos" ? { ...entry, plugin: workspace } : entry,
    )
    const entries = PluginSettings.entries({
      file: appliedSettings,
      bundled: nativeBundled,
      repo: fromRepo.loaded,
      safe: safe !== "off",
    })
    const turns = new Map<string, Turns["Service"]>()
    const grants = new Map<string, string>()
    const grantIdentity = () =>
      JSON.stringify(
        connector.connections().map((connection) => ({
          name: connection.name,
          kind: connection.kind,
          owners: connection.owners,
        })),
      )
    const address = Effect.fnUntraced(function* (
      thread: ChatThread.ChatThread,
    ) {
      if (thread.platform !== "discord")
        return yield* new CloudError({
          operation: "plugin-thread",
          reason: "InvalidInput",
        })
      const current = yield* Effect.serviceOption(PublicSession.CurrentSession)
      const source = Option.isSome(current)
        ? sources.get(current.value.session.id)?.source
        : undefined
      const candidates = connector
        .connections()
        .filter(
          (connection) =>
            connection.kind === "discord" &&
            (source === undefined || connection.name === source.connection),
        )
      const connection = candidates[0]
      const actorId = source?.actorId ?? connection?.owners[0]
      if (
        connection === undefined ||
        actorId === undefined ||
        !connection.owners.includes(actorId)
      )
        return yield* new CloudError({
          operation: "plugin-thread",
          reason: "CapabilityUnavailable",
        })
      return { connectionId: connection.name, threadId: thread.id, actorId }
    })
    const pluginChats: Chats.Chats["Service"] = {
      ...connector.chats,
      get: Effect.fnUntraced(function* (connection) {
        const current = yield* Effect.serviceOption(
          PublicSession.CurrentSession,
        )
        const target = Option.isSome(current)
          ? sources.get(current.value.session.id)
          : undefined
        if (target !== undefined)
          return yield* authorizedChat(
            connector.chats,
            connector.connections,
            target.source,
          ).pipe(Effect.orDie)
        return yield* connector.chats.get(connection)
      }),
    }
    const storeLayer = (plugin: string) =>
      Layer.effectContext(
        Effect.gen(function* () {
          const connection = connector
            .connections()
            .find(
              (entry) => entry.kind === "discord" && entry.owners.length > 0,
            )
          const actorId = connection?.owners[0]
          const background =
            connection === undefined || actorId === undefined
              ? undefined
              : {
                  workspaceId: connector.workspaceId,
                  connectionId: connection.name,
                  actorId,
                }
          const context = yield* Layer.build(
            plugin === "cron"
              ? CronKV.layer(
                  config,
                  connector.workspaceId,
                  plugin,
                  active.current,
                  background,
                )
              : PluginKV.layer(config, connector.workspaceId, plugin),
          )
          const store = Context.get(context, KeyValueStore.KeyValueStore)
          timerStores.set(plugin, store)
          return context
        }),
      ).pipe(
        Layer.provide(
          Layer.succeedContext(
            Context.add(
              world,
              DateTime.CurrentTimeZone,
              DateTime.zoneMakeNamedUnsafe(zone),
            ),
          ),
        ),
      )
    const makeTurns = Effect.fnUntraced(function* (plugin: string) {
      const grant = grantIdentity()
      const backgroundConnection = connector
        .connections()
        .find(
          (connection) =>
            connection.kind === "discord" && connection.owners.length > 0,
        )
      const store = yield* Layer.build(storeLayer(plugin))
      const kv = Context.get(store, KeyValueStore.KeyValueStore)
      const pluginTurns = yield* RemotePluginTurns.make(config, {
        workspaceId: connector.workspaceId,
        plugin,
        address,
      })
      const remote = yield* RemoteTimers.make(config, active.current, plugin, {
        ...(backgroundConnection?.owners[0] === undefined
          ? {}
          : {
              background: {
                workspaceId: connector.workspaceId,
                connectionId: backgroundConnection.name,
                actorId: backgroundConnection.owners[0],
              },
            }),
        encode: Effect.fnUntraced(function* (thread, resolvedTarget) {
          if (thread.platform !== "discord")
            return yield* new CloudError({
              operation: "timer-thread",
              reason: "InvalidInput",
            })
          const current = yield* Effect.serviceOption(
            PublicSession.CurrentSession,
          )
          let target: typeof TimerTarget.Type | undefined
          if (resolvedTarget !== undefined) {
            target = yield* Schema.decodeUnknownEffect(TimerTarget)(
              resolvedTarget,
            ).pipe(
              Effect.mapError(
                () =>
                  new CloudError({
                    operation: "timer-thread",
                    reason: "InvalidInput",
                  }),
              ),
            )
            if (
              target.source.threadId !== thread.id ||
              target.source.platform !== thread.platform
            )
              return yield* new CloudError({
                operation: "timer-thread",
                reason: "InvalidInput",
              })
          } else if (Option.isSome(current)) {
            target = sources.get(current.value.session.id)
          }
          if (
            target?.source.threadId !== thread.id ||
            target.source.platform !== thread.platform
          ) {
            const resolved = yield* pluginTurns.resolve(thread)
            const resolvedAddress = yield* address(thread)
            target = {
              canonical: resolved.threadId,
              source: {
                connection: resolvedAddress.connectionId,
                platform: "discord",
                threadId: resolvedAddress.threadId,
                actorId: resolvedAddress.actorId,
              },
            }
          }
          yield* kv
            .set(
              `native-timer-thread/${target.canonical}`,
              JSON.stringify(target),
            )
            .pipe(
              Effect.mapError(
                () =>
                  new CloudError({
                    operation: "timer-thread",
                    reason: "Transport",
                  }),
              ),
            )
          return target.canonical
        }),
        decode: Effect.fnUntraced(function* (canonical) {
          const text = yield* kv.get(`native-timer-thread/${canonical}`).pipe(
            Effect.mapError(
              () =>
                new CloudError({
                  operation: "timer-thread",
                  reason: "Transport",
                }),
            ),
          )
          if (text === undefined)
            return yield* new CloudError({
              operation: "timer-thread",
              reason: "InvalidResponse",
            })
          const target = yield* Schema.decodeEffect(
            Schema.fromJsonString(TimerTarget),
          )(text).pipe(
            Effect.mapError(
              () =>
                new CloudError({
                  operation: "timer-thread",
                  reason: "InvalidResponse",
                }),
            ),
          )
          if (target.canonical !== canonical)
            return yield* new CloudError({
              operation: "timer-thread",
              reason: "InvalidResponse",
            })
          return ChatThread.make(target.source.platform, target.source.threadId)
        }),
      })
      const service: Turns["Service"] = {
        schedule: remote.schedule,
        cancel: remote.cancel,
        scheduled: remote.scheduled,
        queue: (input) =>
          input.timer === undefined
            ? pluginTurns.queue(input)
            : remote.queueForTimer(input.timer, input),
        start: pluginTurns.start,
      }
      turns.set(plugin, service)
      grants.set(plugin, grant)
      return service
    })
    const ensureTurns = (plugin: string) =>
      Effect.suspend(() => {
        const present = turns.get(plugin)
        return present === undefined || grants.get(plugin) !== grantIdentity()
          ? makeTurns(plugin)
          : Effect.succeed(present)
      }).pipe(Effect.scoped, Effect.provide(world))
    host = yield* Plugins.make({
      entries,
      unloadable: fromRepo.skipped.filter(
        (entry) =>
          !Settings.off(appliedSettings, safe !== "off").has(entry.name),
      ),
      owners: () =>
        connector
          .connections()
          .flatMap((connection) =>
            connection.owners.map((id) => `${connection.kind}:${id}`),
          ),
      reserved: Interactions.ownIds,
      timezone: () => zone,
      timings: inputs.timings,
      once: {
        ...redaction,
        fill: Fill.make({
          data: volume.data,
          fs,
          once: redaction,
          servers: mcp.servers,
        }),
      },
      stopping: () => state.stopping,
      notices: notices.service,
      turns: (plugin) => ({
        start: (input) =>
          ensureTurns(plugin).pipe(
            Effect.flatMap((service) => service.start(input)),
          ),
        queue: (input) =>
          ensureTurns(plugin).pipe(
            Effect.flatMap((service) => service.queue(input)),
          ),
        schedule: (input) =>
          ensureTurns(plugin).pipe(
            Effect.flatMap((service) => service.schedule(input)),
          ),
        cancel: (name) =>
          ensureTurns(plugin).pipe(
            Effect.flatMap((service) => service.cancel(name)),
          ),
        scheduled: () =>
          ensureTurns(plugin).pipe(
            Effect.flatMap((service) => service.scheduled()),
          ),
      }),
      lookup: Security.nativeLookup(
        PluginSettings.lookup(volume.data, nativeEnvironment, fs),
      ),
      scrubBuildError,
      persistence: {
        store: storeLayer,
        activity: yield* RemoteActivity.make(config),
      },
    }).pipe(
      Effect.provide(
        Context.add(
          Context.merge(world, activeContext),
          Chat.Chat,
          PluginTurns.chat(pluginChats, connector.connections),
        ),
      ),
    )
    state.plugins = host.status
    yield* Deferred.succeed(connector.host, host)
    repository = yield* Admin.make({
      config,
      workspaceId: connector.workspaceId,
      volume,
      state,
      running: { list: connector.connections, set: connector.set },
      validateConnections: connector.validate,
      timezone: () => zone,
      apply: {
        scrubLoadError,
        repo: volume.repo,
        formatDeadline: inputs.timings.prettierFormat,
        data: volume.data,
        forced: environment.safeMode,
        initial: safe,
        plugins: host,
        packages,
        mcp,
        bundled: nativeBundled,
        settings: appliedSettings,
        persona,
        skills: { repo, bundled, bundledDirectory: inputs.skills ?? "" },
        notices: notices.service,
        scope: yield* Effect.scope,
        zoned: (next) => {
          zone = next
        },
        announce: Effect.fnUntraced(function* (session, line) {
          const target = sources.get(session)
          if (target === undefined) return
          const chat = yield* authorizedChat(
            connector.chats,
            connector.connections,
            target.source,
          )
          yield* ChatMarkdown.post(
            ChatThread.make(target.source.platform, target.source.threadId),
            `-# ${line}`,
          ).pipe(Effect.provideService(Chat.Chat, chat))
        }),
      },
    }).pipe(Effect.provide(world))
  }
  const taskState = yield* Wire.taskState(config).pipe(Effect.provide(world))
  const native = LocalSessionLive.layer(config, {
    volume,
    timezone: () => zone,
    skills,
    persona,
    safe: safe !== "off",
    workspaceEnabled: host === undefined && workspaceEnabled,
    environment: nativeEnvironment,
    redaction,
    taskState,
    runtime: () => ({
      safe:
        repository === undefined ? safe !== "off" : repository.safe() !== "off",
      persona: repository?.persona() ?? persona,
      skills: repository?.skills() ?? skills,
    }),
    target: (execution) => sources.get(execution.sessionId)?.source,
    ...(connector === undefined
      ? {}
      : {
          progress: Progress.make({
            chats: connector.chats,
            connections: connector.connections,
            sources,
            takeReceipt: connector.feedback.take,
            interval: inputs.timings.statusEditInterval,
            scrub: (sessionId, text) =>
              redaction.scrub(
                sessionId,
                redaction.scrub("cloud-executor", text),
              ),
          }),
          steer: (text, metadata, directory) =>
            readSteer(
              connector.chats,
              connector.connections,
              directory,
              text,
              metadata,
            ).pipe(Effect.provide(world)),
          turn: LocalSessionLive.prepareTurn({
            chats: connector.chats,
            connections: connector.connections,
            sources,
            timerStores,
            reset: (turn, marker, source) =>
              Deferred.await(resetHandler).pipe(
                Effect.flatMap((reset) => reset(turn, marker, source)),
              ),
          }),
        }),
    secrets,
    delivered: Effect.fnUntraced(
      function* (execution, snapshot, outcome) {
        const send = deliverNotice
        if (
          connector === undefined ||
          send === undefined ||
          outcome._tag !== "Answered" ||
          outcome.summary === "[SILENT]"
        )
          return
        const parsedSource = Schema.decodeUnknownOption(Connector.ChatSource)(
          snapshot.metadata,
        )
        const source = Option.isSome(parsedSource)
          ? parsedSource.value
          : sources.get(execution.sessionId)?.source
        if (source === undefined) return
        yield* authorizedChat(connector.chats, connector.connections, source)
        const destination = {
          connection: source.connection,
          thread: ChatThread.toString(
            ChatThread.make(source.platform, source.threadId),
          ),
        }
        const intent = createHash("sha256")
          .update(execution.turnId)
          .digest("hex")
        for (let offset = 0; offset < outcome.summary.length; offset += 8000) {
          yield* send(destination, {
            key: `turn-answer/${intent}/${offset / 8000}`,
            text: redaction.scrub(
              execution.sessionId,
              redaction.scrub(
                "cloud-executor",
                outcome.summary.slice(offset, offset + 8000),
              ),
            ),
          })
        }
      },
      Effect.mapError(() => new TurnError({ reason: "Unavailable" })),
      Effect.provide(world),
    ),
  }).pipe(
    Layer.provide([
      Layer.succeed(Model.Models, models),
      Layer.succeed(CodexAuth, login.auth),
      Layer.succeed(AntigravityAuth, antigravity.auth),
      Layer.succeedContext(activeContext),
      ...(host === undefined ? [] : [Layer.succeed(Plugins.Plugins, host)]),
      ...(servers === undefined
        ? []
        : [Layer.succeed(McpServers.McpServers, servers)]),
      ...(connector === undefined
        ? []
        : [Layer.succeed(Chats.Chats, connector.chats)]),
    ]),
  )
  const nativeContext = yield* Layer.build(native).pipe(Effect.provide(world))
  const sessionControl = Context.get(nativeContext, Native.SessionControl)
  const transportContext = yield* Layer.build(
    Layer.mergeAll(
      Machine.layer({
        directory: join(volume.data, "state/cloud-machines"),
        machineId: config.machineId,
      }),
      WireClient.layer(config),
    ),
  ).pipe(Effect.provide(world))
  const remote = Layer.succeedContext(transportContext)
  const resetClient = yield* ResetControl.client.pipe(
    Effect.provide(transportContext),
  )
  const inspectReset = ResetControl.inspect({
    client: resetClient,
    sessionControl,
  })
  const commandState = yield* CommandState.make(config)
  if (connector === undefined || host === undefined)
    return yield* new CloudError({
      operation: "native-commands",
      reason: "InvalidInput",
    })
  const onReset = yield* Reset.make({
    workspaceId: connector.workspaceId,
    sessionsDirectory: volume.sessions,
    sessionControl,
    plugins: host,
    beforeClaim: inspectReset,
    claimReset: resetClient.claim,
  })
  yield* Deferred.succeed(resetHandler, onReset)
  if (connector !== undefined) {
    if (repository === undefined || commandMcp === undefined)
      return yield* new CloudError({
        operation: "native-commands",
        reason: "InvalidInput",
      })
    const applied = repository
    const mcp = commandMcp
    const ports = new WeakMap<Chats.Live, InteractionPorts>()
    const factory = Effect.fnUntraced(function* (connection: Chats.Live) {
      const existing = ports.get(connection)
      if (existing !== undefined) return existing
      const chat = yield* connector.chats.get(connection.name)
      const service = yield* Commands.make({
        machineId: config.machineId,
        workspaceId: connector.workspaceId,
        connection,
        client: connector.client,
        state,
        repository: Effect.succeed(applied),
        mcp,
        once: redaction,
        claim: (input) =>
          commandState.claim({
            workspaceId: connector.workspaceId,
            connectionId: connection.name,
            threadId: input.thread.id,
            actorId: input.userId,
            eventId: input.eventId,
            command: input.command,
          }),
        known: (thread, userId) =>
          commandState
            .current({
              workspaceId: connector.workspaceId,
              connectionId: connection.name,
              threadId: thread.id,
              actorId: userId,
            })
            .pipe(Effect.map((session) => session !== null && !session.ended)),
        secretTarget: (thread, userId) =>
          commandState
            .current({
              workspaceId: connector.workspaceId,
              connectionId: connection.name,
              threadId: thread.id,
              actorId: userId,
            })
            .pipe(
              Effect.map((session) =>
                session === null || session.ended ? null : session,
              ),
            ),
        secretSaved: (input) =>
          commandState
            .continueSecret({
              workspaceId: connector.workspaceId,
              connectionId: connection.name,
              threadId: input.thread.id,
              actorId: input.userId,
              eventId: input.eventId,
              name: input.name,
              tag: input.tag,
              reloaded: input.reloaded,
            })
            .pipe(Effect.map((result) => result.accepted)),
        accepted: Effect.fnUntraced(function* (receipt, context) {
          if (receipt._tag !== "Reset") return
          const marker = receipt.reset
          if (marker === undefined || context.thread.platform !== "discord")
            return yield* new TurnError({ reason: "InvalidHistory" })
          const activeIds = yield* sessionControl.activeIds
          yield* sessionControl.invalidate(marker.previousSessionId)
          if (receipt.session.machineId !== config.machineId) return
          if (activeIds.length > 0) return
          const info = yield* chat.getThread(context.thread)
          const source = {
            connection: connection.name,
            platform: "discord",
            threadId: context.thread.id,
            actorId: context.userId,
          } satisfies typeof TimerTarget.Type.source
          sources.set(receipt.session.sessionId, {
            canonical: receipt.session.threadId,
            source,
          })
          yield* onReset(
            {
              id: receipt.session.sessionId,
              thread: context.thread,
              kind: info.kind,
              directory: join(
                volume.sessions,
                encodeURIComponent(receipt.session.sessionId).replaceAll(
                  ".",
                  "%2E",
                ),
              ),
            },
            marker,
            source,
          )
        }),
      }).pipe(
        Effect.provideService(Chat.Chat, chat),
        Scope.provide(daemonScope),
        Effect.provide(world),
      )
      ports.set(connection, service)
      return service
    })
    yield* Deferred.succeed(connector.handlers, factory)
  }
  const turns = Clanka.layer.pipe(
    Layer.provide(Layer.succeedContext(nativeContext)),
  )
  const cloudState = CloudState.layer.pipe(Layer.provide(remote))
  const client = Client.adapter.pipe(Layer.provide([remote, cloudState]))
  const readiness = Layer.succeed(Readiness.Readiness, {
    current: Effect.gen(function* () {
      if (host === undefined) return []
      if (connector !== undefined) yield* Deferred.await(connector.handlers)
      yield* host.ready
      return host
        .status()
        .map((plugin) => plugin.name)
        .filter(host.active)
    }),
  })
  const resets = ResetControl.make({
    client: resetClient,
    inspect: inspectReset,
    reset: onReset,
    resolve: Effect.fnUntraced(function* (item) {
      const target = item.target
      if (target === null)
        return yield* new TurnError({ reason: "InvalidHistory" })
      const source = {
        connection: target.connectionId,
        platform: "discord",
        threadId: target.threadId,
        actorId: target.actorId,
      } satisfies typeof TimerTarget.Type.source
      const chat = yield* authorizedChat(
        connector.chats,
        connector.connections,
        source,
      )
      const thread = ChatThread.make(source.platform, source.threadId)
      const info = yield* chat
        .getThread(thread)
        .pipe(Effect.mapError(() => new TurnError({ reason: "Unavailable" })))
      sources.set(item.session.sessionId, {
        canonical: item.session.threadId,
        source,
      })
      return {
        session: {
          id: item.session.sessionId,
          thread,
          kind: info.kind,
          directory: join(
            volume.sessions,
            encodeURIComponent(item.session.sessionId).replaceAll(".", "%2E"),
          ),
        },
        source,
      }
    }),
  })
  yield* resets.run.pipe(Effect.forkIn(daemonScope))
  state.phase = "ready"
  yield* Logger.event("boot.ready", "chad cloud executor is ready", {
    mode: "cloud",
  })
  return yield* Effect.gen(function* () {
    const executor = yield* Executor.Executor
    connector.arrivals.wake = executor.wake
    return yield* executor.run
  }).pipe(
    Effect.provide(
      Executor.layer.pipe(Layer.provide([client, remote, readiness, turns])),
    ),
    Effect.provideService(Login.Unattended, true),
    Effect.provide(world),
  )
})
