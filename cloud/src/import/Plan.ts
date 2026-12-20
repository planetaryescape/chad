import { Cron, Effect, Result, Schema } from "effect"
import { ChatMessage, ChatThread } from "effect/chat"
import * as Execution from "../execution/Protocol.ts"
import {
  Definition as TimerDefinition,
  Queue as TimerQueue,
  Admitted as TimerAdmitted,
} from "../entities/TimerProtocol.ts"
import * as Persistence from "../persistence/Model.ts"
import { ChatSource } from "../connections/Model.ts"
import { timerRequestPayload } from "../entities/TimerPayload.ts"
import { convertSnapshots } from "../workspace/Snapshots.ts"
import { ImportInvalid } from "./Envelope.ts"
import type { ExportEnvelope } from "./Envelope.ts"
import { parseExport, previewEnvelope, RetainedArchive } from "./Preview.ts"
import { ArchivedSession, selectOperationalSource } from "./ArchivedSessions.ts"
import {
  CronJob,
  decodeKeyValues,
  decodeSource,
  DiscordState,
  PersistedSessionContext,
  encodeHistoryChunks,
  TimeZone,
} from "./Source.ts"

export const ImportSettings = Schema.Struct({
  workspaceId: Persistence.Identifier,
  importId: Persistence.Identifier,
  sourceId: Persistence.Identifier,
  archivedSessions: Schema.optionalKey(Schema.Array(ArchivedSession)),
  sessions: Schema.Array(
    Schema.Struct({
      sessionId: Execution.SessionId,
      machineId: Execution.MachineId,
      connectionId: Schema.optionalKey(Persistence.Identifier),
      actorId: Schema.optionalKey(Persistence.Identifier),
    }),
  ),
  timers: Schema.Array(
    Schema.Struct({
      plugin: Schema.NonEmptyString,
      name: Schema.NonEmptyString,
      machineId: Execution.MachineId,
    }),
  ),
  queuedTimers: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        plugin: Schema.NonEmptyString,
        name: Schema.NonEmptyString,
        machineId: Execution.MachineId,
      }),
    ),
  ),
  timerTargets: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        machineId: Execution.MachineId,
        plugin: Persistence.Identifier,
        sourceThread: Schema.NonEmptyString,
        connectionId: Persistence.Identifier,
        actorId: Persistence.Identifier,
      }),
    ),
  ),
  connector: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        connectionId: Persistence.Identifier,
        connectorId: Persistence.Identifier,
        machineId: Execution.MachineId,
      }),
    ),
  ),
  connectors: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        sourceConnection: Schema.NonEmptyString,
        connectionId: Persistence.Identifier,
        connectorId: Persistence.Identifier,
        machineId: Execution.MachineId,
      }),
    ),
  ),
  namespaces: Schema.Array(
    Schema.Struct({
      table: Persistence.Identifier,
      expectedSql: Schema.NullOr(Schema.String),
      plugin: Persistence.Identifier,
      scope: Persistence.Scope,
    }),
  ),
  retained: Schema.Array(RetainedArchive),
  notices: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        key: Persistence.Identifier,
        machineId: Execution.MachineId,
        connectionId: Persistence.Identifier,
        threadId: Schema.NonEmptyString.check(Schema.isMaxLength(1024)),
        direct: Schema.NullOr(Schema.Boolean),
      }),
    ),
  ),
  historicalBindings: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        table: Schema.Literals(["turns", "commands"]),
        key: Schema.NonEmptyString,
        machineId: Execution.MachineId,
        sessionId: Schema.optionalKey(Execution.SessionId),
      }),
    ),
  ),
  quiescence: Schema.optionalKey(
    Schema.Struct({
      confirmedStopped: Schema.Literal(true),
      stoppedAt: Execution.Timestamp,
      evidence: Schema.NonEmptyString,
    }),
  ),
  reconciliations: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        table: Schema.NonEmptyString,
        key: Schema.NonEmptyString,
        disposition: Schema.Literals([
          "confirmed-completed",
          "confirmed-cancelled",
        ]),
        evidence: Schema.NonEmptyString,
      }),
    ),
  ),
  cronTimezone: Schema.optionalKey(TimeZone),
  cronMachines: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: Schema.NonEmptyString,
        machineId: Execution.MachineId,
      }),
    ),
  ),
})
export type ImportSettings = typeof ImportSettings.Type

export interface ImportBlocker {
  readonly reason:
    | "MachineAssignment"
    | "UnresolvedTurn"
    | "BackgroundTasks"
    | "AmbiguousLiveSession"
    | "PendingNotice"
    | "NoticeAssignment"
    | "TimerTargetAssignment"
    | "TimerLaneReconciliation"
    | "PendingSteer"
    | "PendingUpdate"
    | "FrameworkPendingIntent"
    | "ConnectorAssignment"
    | "TargetAdapter"
    | "CronTimezone"
    | "CronReconciliation"
    | "PluginMapping"
  readonly table: string
  readonly key: string
}

export const sha256 = (text: string) =>
  Effect.tryPromise({
    try: async () => {
      const bytes = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(text),
      )
      return Array.from(new Uint8Array(bytes), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("")
    },
    catch: () => new ImportInvalid({ reason: "Envelope" }),
  })

export const planImport = Effect.fnUntraced(function* (
  text: string,
  rawSettings: unknown,
) {
  const envelope = yield* parseExport(text)
  const settings = yield* Schema.decodeUnknownEffect(ImportSettings, {
    onExcessProperty: "error",
  })(rawSettings).pipe(
    Effect.mapError(() => new ImportInvalid({ reason: "Classification" })),
  )
  const selected = yield* selectOperationalSource(
    yield* decodeSource(envelope),
    settings.archivedSessions ?? [],
  )
  const source = selected.operational
  const historicalIdentities = new Set<string>()
  for (const binding of settings.historicalBindings ?? []) {
    const identity = JSON.stringify([binding.table, binding.key])
    const exists =
      binding.table === "turns"
        ? source.turns.some((turn) => turn.request_key === binding.key)
        : source.commands.some((command) => command.event_key === binding.key)
    const session =
      binding.sessionId === undefined
        ? undefined
        : settings.sessions.find(
            (session) => session.sessionId === binding.sessionId,
          )
    const sourceTurn =
      binding.table === "turns"
        ? source.turns.find((turn) => turn.request_key === binding.key)
        : undefined
    const linked =
      sourceTurn?.session_id === null || sourceTurn === undefined
        ? undefined
        : settings.sessions.find(
            (session) => session.sessionId === sourceTurn.session_id,
          )
    if (
      historicalIdentities.has(identity) ||
      !exists ||
      (linked !== undefined && linked.machineId !== binding.machineId) ||
      (sourceTurn?.session_id != null &&
        binding.sessionId !== undefined &&
        sourceTurn.session_id !== binding.sessionId) ||
      (binding.sessionId !== undefined &&
        session?.machineId !== binding.machineId)
    )
      return yield* new ImportInvalid({ reason: "Classification" })
    historicalIdentities.add(identity)
  }
  const blockers: Array<ImportBlocker> = []
  const mappedTables = new Set([
    "sessions",
    "session_messages",
    "turns",
    "steers",
    "prompts",
    "commands",
    "session_updates",
    "notices",
    "timers",
  ])
  const extraDispositions: Array<RetainedArchive> = []
  const scoped: Array<{
    readonly sourceTable: string
    readonly key: string
    readonly plugin: string
    readonly scope: Persistence.Scope
    readonly value: Persistence.Payload
  }> = []
  const cronJobs = []
  const cronTable = envelope.tables.find(
    (table) => table.name === "plugin_kv_cron",
  )
  if (cronTable) {
    const values = yield* decodeKeyValues(envelope, cronTable.name)
    const targets = new Map(
      (settings.cronMachines ?? []).map((entry) => [
        entry.name,
        entry.machineId,
      ]),
    )
    if (targets.size !== (settings.cronMachines ?? []).length) {
      return yield* new ImportInvalid({ reason: "Classification" })
    }
    const jobNames = new Set<string>()
    for (const row of values) {
      if (typeof row.value !== "string")
        return yield* new ImportInvalid({ reason: "SourceSchema" })
      const job = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(CronJob),
        { onExcessProperty: "error" },
      )(row.value).pipe(
        Effect.mapError(() => new ImportInvalid({ reason: "SourceSchema" })),
      )
      if (
        job.name !== row.key ||
        (job.at === undefined) === (job.cron === undefined)
      ) {
        return yield* new ImportInvalid({ reason: "SourceSchema" })
      }
      jobNames.add(job.name)
      const timerName = `${job.name}#${job.id}`
      const timer = source.timers.find(
        (entry) => entry.plugin === "cron" && entry.name === timerName,
      )
      const timerMachine = settings.timers.find(
        (entry) => entry.plugin === "cron" && entry.name === timerName,
      )?.machineId
      const jobMachine = targets.get(job.name)
      if (timerMachine && jobMachine && timerMachine !== jobMachine) {
        return yield* new ImportInvalid({ reason: "Classification" })
      }
      const machine = jobMachine ?? timerMachine ?? null
      const timezone = job.timezone ?? settings.cronTimezone ?? null
      if (!machine)
        blockers.push({
          reason: "MachineAssignment",
          table: cronTable.name,
          key: job.name,
        })
      if (timezone === null)
        blockers.push({
          reason: "CronTimezone",
          table: cronTable.name,
          key: job.name,
        })
      if (job.cron !== undefined && timezone !== null) {
        if (
          job.cron.trim().split(/\s+/).length !== 5 ||
          Result.isFailure(Cron.parse(job.cron, timezone))
        ) {
          return yield* new ImportInvalid({ reason: "SourceSchema" })
        }
      }
      if (job.started) {
        blockers.push({
          reason: "CronReconciliation",
          table: cronTable.name,
          key: `${job.name}/started`,
        })
      }
      if ((job.enabled && !timer) || (!job.enabled && timer)) {
        blockers.push({
          reason: "CronReconciliation",
          table: cronTable.name,
          key: job.name,
        })
      }
      if (
        timer &&
        (timer.thread !== job.thread ||
          timer.prompt !== job.prompt ||
          timer.label !== job.name ||
          timer.mention !== (job.notify ? (job.owner ?? null) : null) ||
          timer.cron !== (job.cron ?? null) ||
          (job.cron === undefined && timer.next_run !== job.at) ||
          (job.cron !== undefined &&
            timezone !== null &&
            timer.timezone !== timezone))
      )
        blockers.push({
          reason: "CronReconciliation",
          table: cronTable.name,
          key: job.name,
        })
      const workspaceRecord: {
        readonly version: 1
        readonly workspaceId: string
        readonly name: string
        readonly targetMachineId: Execution.MachineId | null
        readonly timezone: string | null
        readonly job: typeof CronJob.Type
      } = {
        version: 1,
        workspaceId: settings.workspaceId,
        name: job.name,
        targetMachineId: machine,
        timezone,
        job,
      }
      cronJobs.push({
        source: job,
        timerName,
        machineId: machine,
        timezone,
        workspaceRecord,
      })
    }
    if (Array.from(targets.keys()).some((name) => !jobNames.has(name))) {
      return yield* new ImportInvalid({ reason: "Classification" })
    }
    mappedTables.add(cronTable.name)
    extraDispositions.push(retainedFor(envelope, cronTable.name))
  } else if ((settings.cronMachines?.length ?? 0) > 0) {
    return yield* new ImportInvalid({ reason: "Classification" })
  }
  let workspace: Effect.Success<ReturnType<typeof convertSnapshots>> | null =
    null
  const connections: Array<{
    readonly connectionId: string
    readonly connectorId: string
    readonly machineId: string
    readonly shardId: string
    readonly resume: Persistence.Payload
  }> = []
  const connectorAssignments = new Map(
    (settings.connectors ?? []).map((entry) => [entry.sourceConnection, entry]),
  )
  if (
    connectorAssignments.size !== (settings.connectors ?? []).length ||
    new Set(
      (settings.connectors ?? []).map((entry) =>
        JSON.stringify([entry.connectorId, entry.connectionId]),
      ),
    ).size !== (settings.connectors ?? []).length
  )
    return yield* new ImportInvalid({ reason: "Classification" })
  const usedConnections = new Set<string>()
  const todos = envelope.tables.find(
    (table) => table.name === "plugin_kv_todos",
  )
  if (todos) {
    const values = yield* decodeKeyValues(envelope, todos.name)
    const parsed = new Map<string, unknown>()
    for (const row of values) {
      if (
        !["workspace", "notes.workspace", "catalog.workspace"].includes(
          row.key,
        ) ||
        typeof row.value !== "string" ||
        parsed.has(row.key)
      )
        return yield* new ImportInvalid({ reason: "Classification" })
      const json = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Json),
      )(row.value).pipe(
        Effect.mapError(() => new ImportInvalid({ reason: "SourceSchema" })),
      )
      parsed.set(row.key, json)
    }
    workspace = yield* convertSnapshots({
      tasks: parsed.get("workspace") ?? { version: 1, tasks: [] },
      notes: parsed.get("notes.workspace") ?? { version: 1, notes: [] },
      catalog: parsed.get("catalog.workspace") ?? {
        version: 1,
        catalog: {
          revision: 1,
          projects: [],
          tags: [],
          memberships: [],
          tagAssignments: [],
          relationships: [],
          legacyMappings: [],
        },
      },
    }).pipe(
      Effect.mapError(() => new ImportInvalid({ reason: "SourceSchema" })),
    )
    mappedTables.add(todos.name)
    extraDispositions.push(retainedFor(envelope, todos.name))
  }
  const discord = yield* decodeKeyValues(envelope, "core_discord_shards")
  for (const row of discord) {
    const match = /^(?:(.+)\/)?(dfx-shard-state-[0-9]+-[1-9][0-9]*)$/.exec(
      row.key,
    )
    const sourceConnection = match?.[1]
    const shardId = match?.[2]
    if (shardId === undefined || typeof row.value !== "string") {
      return yield* new ImportInvalid({ reason: "SourceSchema" })
    }
    const value = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(DiscordState),
      { onExcessProperty: "error" },
    )(row.value).pipe(
      Effect.mapError(() => new ImportInvalid({ reason: "SourceSchema" })),
    )
    const suffix = shardId
      .replace("dfx-shard-state-", "")
      .split("-")
      .map(Number)
    if (
      suffix[0] === undefined ||
      suffix[1] === undefined ||
      !Number.isSafeInteger(suffix[0]) ||
      !Number.isSafeInteger(suffix[1]) ||
      suffix[0] >= suffix[1]
    ) {
      return yield* new ImportInvalid({ reason: "SourceSchema" })
    }
    const assignment =
      sourceConnection === undefined
        ? settings.connector
        : connectorAssignments.get(sourceConnection)
    if (sourceConnection !== undefined) usedConnections.add(sourceConnection)
    if (!assignment) {
      blockers.push({
        reason: "ConnectorAssignment",
        table: "core_discord_shards",
        key: row.key,
      })
    } else {
      connections.push({
        connectionId: assignment.connectionId,
        connectorId: assignment.connectorId,
        machineId: assignment.machineId,
        shardId,
        resume: { _tag: "Json", content: value },
      })
    }
  }
  if (
    Array.from(connectorAssignments.keys()).some(
      (name) => !usedConnections.has(name),
    )
  )
    return yield* new ImportInvalid({ reason: "Classification" })
  if (envelope.tables.some((table) => table.name === "core_discord_shards"))
    mappedTables.add("core_discord_shards")
  const namespaceNames = new Set<string>()
  for (const namespace of settings.namespaces) {
    if (
      namespaceNames.has(namespace.table) ||
      namespace.plugin.startsWith("chad.import.") ||
      ["todos", "cron", "core_discord_shards"].includes(namespace.plugin) ||
      mappedTables.has(namespace.table) ||
      !namespace.table.startsWith("plugin_kv_") ||
      namespace.plugin !== namespace.table.slice("plugin_kv_".length) ||
      namespace.scope._tag !== "Machine" ||
      namespace.scope.workspaceId !== settings.workspaceId ||
      !envelope.tables.some((table) => table.name === namespace.table) ||
      envelope.schema.find(
        (entry) => entry.type === "table" && entry.name === namespace.table,
      )?.sql !== namespace.expectedSql
    )
      return yield* new ImportInvalid({ reason: "Classification" })
    namespaceNames.add(namespace.table)
    const values = yield* decodeKeyValues(envelope, namespace.table)
    for (const row of values) {
      let value: Persistence.Payload
      if (typeof row.value === "string") {
        value = { _tag: "Json", content: row.value }
      } else {
        let binary = ""
        for (const byte of row.value) binary += String.fromCharCode(byte)
        value = { _tag: "Bytes", base64: btoa(binary) }
      }
      scoped.push({
        sourceTable: namespace.table,
        key: row.key,
        plugin: namespace.plugin,
        scope: namespace.scope,
        value,
      })
    }
    mappedTables.add(namespace.table)
    extraDispositions.push(retainedFor(envelope, namespace.table))
  }
  const duplicateDispositions = new Set(
    extraDispositions.map((entry) => entry.table),
  )
  if (
    settings.retained.some((entry) => duplicateDispositions.has(entry.table))
  ) {
    return yield* new ImportInvalid({ reason: "Classification" })
  }
  yield* previewEnvelope(envelope, [...settings.retained, ...extraDispositions])
  const assignments = new Map<string, ImportSettings["sessions"][number]>(
    settings.sessions.map((entry) => [entry.sessionId, entry]),
  )
  const scopedIdentities = scoped.map((entry) =>
    JSON.stringify([entry.scope, entry.plugin, entry.key]),
  )
  if (new Set(scopedIdentities).size !== scopedIdentities.length) {
    return yield* new ImportInvalid({ reason: "Classification" })
  }
  const timerAssignments = new Map(
    settings.timers.map((entry) => [
      JSON.stringify([entry.plugin, entry.name]),
      entry.machineId,
    ]),
  )
  if (
    assignments.size !== settings.sessions.length ||
    timerAssignments.size !== settings.timers.length ||
    settings.sessions.some(
      (entry) =>
        !source.sessions.some((session) => session.id === entry.sessionId),
    ) ||
    settings.timers.some(
      (entry) =>
        !source.timers.some(
          (timer) => timer.plugin === entry.plugin && timer.name === entry.name,
        ) &&
        !source.pendingIntents.some(
          (pending) =>
            pending.intent._tag === "TimerRun" &&
            pending.intent.payload.plugin === entry.plugin &&
            pending.intent.payload.name === entry.name,
        ),
    )
  )
    return yield* new ImportInvalid({ reason: "Classification" })
  const sessions: Array<{
    source: (typeof source.sessions)[number]
    machineId: Execution.MachineId | null
    target: {
      readonly connectionId: string
      readonly threadId: string
      readonly actorId: string
      readonly machineId: Execution.MachineId
    } | null
    threadId: typeof Execution.ThreadId.Type | null
    sourceChatSource: typeof ChatSource.Type | null
    context: typeof PersistedSessionContext.Type
    historyChunks: ReturnType<typeof encodeHistoryChunks>
  }> = []
  const liveThreads = new Set<string>()
  const history = new Map<string, Array<(typeof source.messages)[number]>>()
  for (const message of source.messages) {
    const entries = history.get(message.session_id) ?? []
    entries.push(message)
    history.set(message.session_id, entries)
  }
  for (const session of source.sessions) {
    const assignment = assignments.get(session.id)
    const machineId = assignment?.machineId
    if (!machineId)
      blockers.push({
        reason: "MachineAssignment",
        table: "sessions",
        key: session.id,
      })
    const nativeThread = session.thread.startsWith("discord:")
      ? session.thread.slice("discord:".length)
      : null
    let target: {
      readonly connectionId: string
      readonly threadId: string
      readonly actorId: string
      readonly machineId: Execution.MachineId
    } | null = null
    let threadId: typeof Execution.ThreadId.Type | null = null
    let sourceChatSource: typeof ChatSource.Type | null = null
    if (assignment?.connectionId && assignment.actorId && nativeThread) {
      target = {
        connectionId: assignment.connectionId,
        threadId: nativeThread,
        actorId: assignment.actorId,
        machineId: assignment.machineId,
      }
      threadId = yield* Schema.decodeUnknownEffect(Execution.ThreadId)(
        `chat-thread:${yield* sha256(
          JSON.stringify([
            settings.workspaceId,
            target.connectionId,
            target.threadId,
          ]),
        )}`,
      ).pipe(
        Effect.mapError(() => new ImportInvalid({ reason: "SourceSchema" })),
      )
      sourceChatSource = yield* Schema.decodeUnknownEffect(ChatSource)({
        _tag: "ChatSource",
        version: 1,
        connection: target.connectionId,
        platform: "discord",
        threadId: target.threadId,
        messageId: session.last_message_id ?? `import:${session.id}`,
        actorId: target.actorId,
        attachments: [],
      }).pipe(
        Effect.mapError(() => new ImportInvalid({ reason: "SourceSchema" })),
      )
    } else {
      blockers.push({
        reason: "ConnectorAssignment",
        table: "sessions",
        key: session.id,
      })
    }
    if (session.ended_at === null) {
      if (liveThreads.has(session.thread))
        blockers.push({
          reason: "AmbiguousLiveSession",
          table: "sessions",
          key: session.id,
        })
      liveThreads.add(session.thread)
    }
    if (session.tasks.length > 0 && !settings.quiescence)
      blockers.push({
        reason: "BackgroundTasks",
        table: "sessions",
        key: session.id,
      })
    const context = yield* Schema.decodeUnknownEffect(PersistedSessionContext)({
      history: (history.get(session.id) ?? [])
        .sort((a, b) => a.seq - b.seq)
        .map((message) => message.message),
      environment: session.environment,
      system: session.system,
    }).pipe(
      Effect.mapError(() => new ImportInvalid({ reason: "SourceSchema" })),
    )
    sessions.push({
      source: session,
      machineId: machineId ?? null,
      target,
      threadId,
      sourceChatSource,
      context,
      historyChunks: encodeHistoryChunks(context),
    })
  }
  for (const turn of source.turns) {
    if (turn.outcome === null)
      blockers.push({
        reason: "UnresolvedTurn",
        table: "turns",
        key: turn.request_key,
      })
  }
  const noticeAssignments = new Set<string>()
  for (const assignment of settings.notices ?? []) {
    const sessionRoutes = sessions.filter(
      (session) =>
        session.target?.machineId === assignment.machineId &&
        session.target.connectionId === assignment.connectionId &&
        session.target.threadId === assignment.threadId,
    )
    const sessionRoute = sessionRoutes.some(
      (session) =>
        assignment.direct === null ||
        session.source.kind === null ||
        assignment.direct === (session.source.kind === "direct"),
    )
    const connectorRoute =
      (settings.connectors ?? []).some(
        (connector) =>
          connector.connectionId === assignment.connectionId &&
          connector.machineId === assignment.machineId,
      ) ||
      (settings.connector?.connectionId === assignment.connectionId &&
        settings.connector.machineId === assignment.machineId)
    if (
      noticeAssignments.has(assignment.key) ||
      !source.notices.some((notice) => notice.key === assignment.key) ||
      (sessionRoutes.length > 0 && !sessionRoute) ||
      (!sessionRoute && !connectorRoute)
    )
      return yield* new ImportInvalid({ reason: "Classification" })
    noticeAssignments.add(assignment.key)
  }
  const knownTurns = new Set(source.turns.map((turn) => turn.turn_id))
  for (const steer of source.steers) {
    if (steer.turn_id === null || !knownTurns.has(steer.turn_id)) {
      blockers.push({
        reason: "PendingSteer",
        table: "steers",
        key: steer.request_key,
      })
    }
  }
  for (const notice of source.notices) {
    if (!noticeAssignments.has(notice.key))
      blockers.push({
        reason: "NoticeAssignment",
        table: "notices",
        key: notice.key,
      })
    if (notice.holds === 1 && notice.delivered !== 1)
      blockers.push({
        reason: "PendingNotice",
        table: "notices",
        key: notice.key,
      })
  }
  const timers = []
  for (const timer of source.timers) {
    const key = JSON.stringify([timer.plugin, timer.name])
    const machineId =
      timerAssignments.get(key) ??
      cronJobs.find(
        (job) => timer.plugin === "cron" && job.timerName === timer.name,
      )?.machineId
    if (!machineId) {
      blockers.push({ reason: "MachineAssignment", table: "timers", key })
      timers.push({ source: timer, definition: null })
    } else {
      const definition = yield* Schema.decodeUnknownEffect(TimerDefinition)({
        run: {
          key: `timer/${timer.plugin}/${timer.name}/${timer.next_run}`,
          machineId,
          plugin: timer.plugin,
          thread: timer.thread,
          prompt: timer.prompt,
          label: timer.label,
          mention: timer.mention,
        },
        at: timer.next_run,
        recurrence:
          timer.cron === null
            ? null
            : { cron: timer.cron, timezone: timer.timezone },
      }).pipe(
        Effect.mapError(() => new ImportInvalid({ reason: "SourceSchema" })),
      )
      timers.push({ source: timer, definition })
    }
  }
  for (const table of envelope.tables) {
    if (
      table.name.startsWith("plugin_kv_") &&
      !mappedTables.has(table.name) &&
      table.rowCount > 0
    ) {
      blockers.push({
        reason: "PluginMapping",
        table: table.name,
        key: "namespace",
      })
    }
  }
  const queuedAssignments = new Map(
    (settings.queuedTimers ?? []).map((entry) => [
      JSON.stringify([entry.plugin, entry.name]),
      entry.machineId,
    ]),
  )
  if (queuedAssignments.size !== (settings.queuedTimers ?? []).length)
    return yield* new ImportInvalid({ reason: "Classification" })
  const queuedRuns: Array<{
    source: Extract<
      (typeof source.pendingIntents)[number]["intent"],
      { _tag: "TimerRun" }
    >["payload"]
    machineId: Execution.MachineId | null
    definition: typeof TimerQueue.Type | null
    continuation: boolean
    admission: "unadmitted" | "session-admitted" | "turn-started" | "terminal"
  }> = []
  const admittedQueue = new Set<string>()
  const obsoleteQueue = new Set<string>()
  const cronQueueReconciliation = new Set<string>()
  const reconciledQueues = new Set<string>()
  for (const entry of source.pendingIntents) {
    if (entry.intent._tag !== "TimerRun") continue
    const run = entry.intent.payload
    if (
      source.turns.some((turn) => turn.request_key === run.key) ||
      source.pendingIntents.some(
        (pending) =>
          pending.intent._tag === "Plugin" &&
          pending.intent.payload.key === run.key,
      )
    )
      admittedQueue.add(entry.rowKey)
    else if (
      run.scheduledAt !== undefined &&
      !source.timers.some(
        (timer) =>
          timer.plugin === run.plugin &&
          timer.name === run.name &&
          timer.next_run === run.scheduledAt,
      )
    )
      obsoleteQueue.add(entry.rowKey)
  }
  for (const entry of source.pendingIntents) {
    if (
      entry.intent._tag !== "TimerRun" ||
      admittedQueue.has(entry.rowKey) ||
      obsoleteQueue.has(entry.rowKey) ||
      entry.intent.payload.plugin !== "cron"
    )
      continue
    const run = entry.intent.payload
    const job = cronJobs.find(
      (job) => job.timerName === run.name && job.source.name === run.label,
    )
    if (!job || (run.scheduledAt !== undefined && !job.source.enabled)) {
      cronQueueReconciliation.add(entry.rowKey)
      blockers.push({
        reason: "FrameworkPendingIntent",
        table: "cluster_messages",
        key: entry.rowKey,
      })
      if (
        (settings.reconciliations ?? []).some(
          (resolution) =>
            resolution.table === "cluster_messages" &&
            resolution.key === entry.rowKey,
        )
      )
        reconciledQueues.add(entry.rowKey)
    }
  }
  for (const entry of source.pendingIntents) {
    if (entry.intent._tag !== "TimerRun") continue
    if (obsoleteQueue.has(entry.rowKey) || reconciledQueues.has(entry.rowKey))
      continue
    const run = entry.intent.payload
    if (entry.entityId !== `${run.plugin}/${run.name}`)
      return yield* new ImportInvalid({ reason: "SourceSchema" })
    const key = JSON.stringify([run.plugin, run.name])
    const admittedTurn = source.turns.find(
      (turn) => turn.request_key === run.key,
    )
    const admittedMachine = settings.sessions.find(
      (session) => session.sessionId === admittedTurn?.session_id,
    )?.machineId
    const machineId =
      queuedAssignments.get(key) ??
      timerAssignments.get(key) ??
      cronJobs.find(
        (job) => run.plugin === "cron" && job.timerName === run.name,
      )?.machineId ??
      admittedMachine ??
      null
    if (admittedMachine && machineId !== admittedMachine)
      return yield* new ImportInvalid({ reason: "Classification" })
    const currentCron = cronJobs.find(
      (job) =>
        run.plugin === "cron" &&
        job.timerName === run.name &&
        job.source.name === run.label,
    )
    if (
      !admittedQueue.has(entry.rowKey) &&
      currentCron?.machineId != null &&
      machineId !== currentCron.machineId
    )
      return yield* new ImportInvalid({ reason: "Classification" })
    let definition: typeof TimerQueue.Type | null = null
    if (machineId) {
      definition = yield* Schema.decodeUnknownEffect(TimerQueue)({
        run: {
          key: run.key,
          machineId,
          plugin: run.plugin,
          thread: run.thread,
          prompt: run.prompt,
          label: run.label,
          mention: run.mention ?? null,
        },
      }).pipe(
        Effect.mapError(() => new ImportInvalid({ reason: "SourceSchema" })),
      )
    } else {
      blockers.push({
        reason: "MachineAssignment",
        table: "cluster_messages",
        key: entry.rowKey,
      })
    }
    let admission: (typeof queuedRuns)[number]["admission"] = "unadmitted"
    if (admittedTurn?.outcome != null) admission = "terminal"
    else if (admittedTurn?.turn_id != null) admission = "turn-started"
    else if (admittedQueue.has(entry.rowKey)) admission = "session-admitted"
    queuedRuns.push({
      source: run,
      machineId,
      definition,
      continuation: admittedQueue.has(entry.rowKey),
      admission,
    })
  }
  const sourceOnlyRuns: typeof queuedRuns = []
  for (const entry of source.pendingIntents) {
    if (entry.intent._tag !== "Plugin") continue
    const payload = entry.intent.payload
    const name = payload.timer?.name ?? payload.queuedFor
    if (
      name === undefined ||
      queuedRuns.some((run) => run.source.key === payload.key)
    )
      continue
    const turn = source.turns.find((turn) => turn.request_key === payload.key)
    const session =
      sessions.find((session) => turn?.session_id === session.source.id) ??
      sessions.find(
        (session) =>
          session.source.thread === entry.entityId &&
          session.source.ended_at === null,
      )
    if (!session?.machineId) continue
    const laneMachine =
      queuedAssignments.get(JSON.stringify([payload.plugin, name])) ??
      timerAssignments.get(JSON.stringify([payload.plugin, name])) ??
      cronJobs.find(
        (job) => payload.plugin === "cron" && job.timerName === name,
      )?.machineId
    if (laneMachine && laneMachine !== session.machineId)
      return yield* new ImportInvalid({ reason: "Classification" })
    const run = {
      key: payload.key,
      plugin: payload.plugin,
      name,
      thread: session.source.thread,
      prompt: payload.prompt,
      label: payload.label,
      ...(payload.mention === undefined ? {} : { mention: payload.mention }),
      ...(payload.timer === undefined
        ? {}
        : { scheduledAt: payload.timer.scheduledAt }),
    }
    const definition = yield* Schema.decodeUnknownEffect(TimerQueue)({
      run: {
        key: run.key,
        machineId: session.machineId,
        plugin: run.plugin,
        thread: run.thread,
        prompt: run.prompt,
        label: run.label,
        mention: run.mention ?? null,
      },
    }).pipe(
      Effect.mapError(() => new ImportInvalid({ reason: "SourceSchema" })),
    )
    let admission: (typeof queuedRuns)[number]["admission"] = "session-admitted"
    if (turn?.outcome != null) admission = "terminal"
    else if (turn?.turn_id != null) admission = "turn-started"
    sourceOnlyRuns.push({
      source: run,
      machineId: session.machineId,
      definition,
      continuation: true,
      admission,
    })
  }
  queuedRuns.unshift(...sourceOnlyRuns)
  const admittedLanes = new Map<string, Set<string>>()
  for (const queued of queuedRuns) {
    if (!queued.continuation) continue
    const lane = JSON.stringify([
      queued.machineId,
      queued.source.plugin,
      queued.source.name,
    ])
    const keys = admittedLanes.get(lane) ?? new Set<string>()
    keys.add(queued.source.key)
    admittedLanes.set(lane, keys)
  }
  for (const [lane, keys] of admittedLanes) {
    if (keys.size > 1)
      blockers.push({
        reason: "TimerLaneReconciliation",
        table: "cluster_messages",
        key: lane,
      })
  }
  for (const assignment of settings.queuedTimers ?? []) {
    if (
      !source.pendingIntents.some(
        ({ intent }) =>
          (intent._tag === "TimerRun" &&
            intent.payload.plugin === assignment.plugin &&
            intent.payload.name === assignment.name) ||
          (intent._tag === "Plugin" &&
            intent.payload.plugin === assignment.plugin &&
            (intent.payload.timer?.name ?? intent.payload.queuedFor) ===
              assignment.name),
      )
    )
      return yield* new ImportInvalid({ reason: "Classification" })
  }
  const pendingIntents = source.pendingIntents.map((entry) => {
    if (entry.kind === 1) return { ...entry, disposition: "coordination-only" }
    if (entry.intent._tag === "TimerWake") {
      const wake = entry.intent.payload
      const timer = source.timers.find(
        (timer) =>
          timer.plugin === wake.plugin &&
          timer.name === wake.name &&
          timer.next_run === wake.at,
      )
      if (entry.entityId !== `${wake.plugin}/${wake.name}`)
        blockers.push({
          reason: "FrameworkPendingIntent",
          table: "cluster_messages",
          key: entry.rowKey,
        })
      return {
        ...entry,
        disposition: timer ? "mapped-timer" : "obsolete-wakeup",
      }
    }
    if (entry.intent._tag === "TimerRun") {
      if (reconciledQueues.has(entry.rowKey))
        return { ...entry, disposition: "reconciled-queue" }
      if (cronQueueReconciliation.has(entry.rowKey))
        return { ...entry, disposition: "requires-reconciliation" }
      if (obsoleteQueue.has(entry.rowKey))
        return { ...entry, disposition: "obsolete-queue" }
      if (admittedQueue.has(entry.rowKey))
        return { ...entry, disposition: "mapped-execution" }
      return { ...entry, disposition: "mapped-queue" }
    }
    blockers.push({
      reason: "FrameworkPendingIntent",
      table: "cluster_messages",
      key: entry.rowKey,
    })
    return { ...entry, disposition: "requires-reconciliation" }
  })
  const explicitTimerTargets = new Map(
    (settings.timerTargets ?? []).map((target) => [
      JSON.stringify([target.machineId, target.plugin, target.sourceThread]),
      target,
    ]),
  )
  if (explicitTimerTargets.size !== (settings.timerTargets ?? []).length)
    return yield* new ImportInvalid({ reason: "Classification" })
  const timerTargets: Array<{
    machineId: Execution.MachineId
    plugin: string
    sourceThread: string
    target: {
      workspaceId: string
      connectionId: string
      actorId: string
      threadId: string
    }
    session: {
      sessionId: Execution.SessionId
      threadId: typeof Execution.ThreadId.Type
    }
  }> = []
  const timerLanes = [
    ...timers.flatMap((timer) =>
      timer.definition === null
        ? []
        : [
            {
              machineId: timer.definition.run.machineId,
              plugin: timer.source.plugin,
              sourceThread: timer.source.thread,
            },
          ],
    ),
    ...queuedRuns.flatMap((run) =>
      run.machineId === null
        ? []
        : [
            {
              machineId: run.machineId,
              plugin: run.source.plugin,
              sourceThread: run.source.thread,
            },
          ],
    ),
    ...cronJobs.flatMap((job) =>
      job.machineId === null
        ? []
        : [
            {
              machineId: job.machineId,
              plugin: "cron",
              sourceThread: job.source.thread,
            },
          ],
    ),
    ...source.pendingIntents.flatMap((entry) => {
      const intent = entry.intent
      if (
        intent._tag !== "TimerRun" &&
        !(
          intent._tag === "Plugin" &&
          (intent.payload.timer !== undefined ||
            intent.payload.queuedFor !== undefined)
        )
      )
        return []
      const turn = source.turns.find(
        (turn) => turn.request_key === intent.payload.key,
      )
      const session = sessions.find(
        (session) => turn?.session_id === session.source.id,
      )
      if (!session?.machineId) return []
      return [
        {
          machineId: session.machineId,
          plugin: intent.payload.plugin,
          sourceThread: session.source.thread,
        },
      ]
    }),
  ]
  const visitedLanes = new Set<string>()
  for (const lane of timerLanes) {
    const identity = JSON.stringify([
      lane.machineId,
      lane.plugin,
      lane.sourceThread,
    ])
    if (visitedLanes.has(identity)) continue
    visitedLanes.add(identity)
    const explicit = explicitTimerTargets.get(identity)
    const candidates = sessions.filter(
      (session) =>
        session.source.ended_at === null &&
        session.source.thread === lane.sourceThread &&
        session.target?.machineId === lane.machineId,
    )
    const inferred = candidates.length === 1 ? candidates[0]?.target : null
    const route = explicit ?? inferred
    if (!route || !lane.sourceThread.startsWith("discord:")) {
      blockers.push({
        reason: "TimerTargetAssignment",
        table: "timers",
        key: identity,
      })
      continue
    }
    const nativeThread = lane.sourceThread.slice("discord:".length)
    const target = yield* Schema.decodeUnknownEffect(
      Schema.Struct({
        workspaceId: Persistence.Identifier,
        connectionId: Persistence.Identifier,
        actorId: Persistence.Identifier,
        threadId: Persistence.Identifier,
      }),
    )({
      workspaceId: settings.workspaceId,
      connectionId: route.connectionId,
      actorId: route.actorId,
      threadId: nativeThread,
    }).pipe(
      Effect.mapError(() => new ImportInvalid({ reason: "Classification" })),
    )
    const canonical = yield* sha256(
      JSON.stringify([settings.workspaceId, target.connectionId, nativeThread]),
    )
    const existing = sessions.find(
      (session) =>
        session.source.ended_at === null &&
        session.machineId === lane.machineId &&
        session.target?.connectionId === target.connectionId &&
        session.target.threadId === nativeThread &&
        session.target.actorId === target.actorId,
    )
    if (
      sessions.some(
        (session) =>
          session.source.ended_at === null &&
          session.threadId === `chat-thread:${canonical}` &&
          (session.machineId !== lane.machineId ||
            session.target?.actorId !== target.actorId),
      )
    )
      return yield* new ImportInvalid({ reason: "Classification" })
    const session = yield* Schema.decodeUnknownEffect(
      Schema.Struct({
        sessionId: Execution.SessionId,
        threadId: Execution.ThreadId,
      }),
    )({
      sessionId: existing?.source.id ?? `chat-session:${canonical}`,
      threadId: `chat-thread:${canonical}`,
    }).pipe(
      Effect.mapError(() => new ImportInvalid({ reason: "Classification" })),
    )
    timerTargets.push({
      machineId: yield* Schema.decodeUnknownEffect(Execution.MachineId)(
        lane.machineId,
      ).pipe(
        Effect.mapError(() => new ImportInvalid({ reason: "Classification" })),
      ),
      plugin: lane.plugin,
      sourceThread: lane.sourceThread,
      target,
      session,
    })
  }
  if (
    Array.from(explicitTimerTargets.keys()).some(
      (identity) => !visitedLanes.has(identity),
    )
  )
    return yield* new ImportInvalid({ reason: "Classification" })
  const timerAuthorities = new Map<string, string>()
  for (const route of timerTargets) {
    const identity = JSON.stringify([route.machineId, route.session.threadId])
    const actor = timerAuthorities.get(identity)
    if (actor !== undefined && actor !== route.target.actorId)
      return yield* new ImportInvalid({ reason: "Classification" })
    timerAuthorities.set(identity, route.target.actorId)
  }
  for (const timer of timers) {
    const definition = timer.definition
    if (definition === null) continue
    const target = timerTargets.find(
      (target) =>
        target.machineId === definition.run.machineId &&
        target.plugin === timer.source.plugin &&
        target.sourceThread === timer.source.thread,
    )
    if (target)
      timer.definition = {
        ...definition,
        run: { ...definition.run, thread: target.session.threadId },
      }
  }
  for (const queued of queuedRuns) {
    const definition = queued.definition
    if (definition === null) continue
    const target = timerTargets.find(
      (target) =>
        target.machineId === queued.machineId &&
        target.plugin === queued.source.plugin &&
        target.sourceThread === queued.source.thread,
    )
    if (target)
      queued.definition = TimerQueue.make({
        ...definition,
        run: { ...definition.run, thread: target.session.threadId },
      })
  }
  const pendingRequests: Array<{
    admission: Execution.AdmitInput
    continuation: boolean
  }> = []
  const executionRequests: Array<{
    admission: Execution.AdmitInput
    sourceRequestKey: string
    sourceTurn: (typeof source.turns)[number] | null
    disposition: "pending" | "continuation" | "finished" | "cancelled"
  }> = []
  const resolvedPending = new Set<string>()
  for (const entry of source.pendingIntents) {
    const intent = entry.intent
    if (
      intent._tag !== "Message" &&
      intent._tag !== "Plugin" &&
      !(intent._tag === "TimerRun" && admittedQueue.has(entry.rowKey))
    )
      continue
    const payload = intent.payload
    const turn =
      source.turns.find((turn) => turn.request_key === payload.key) ?? null
    if (turn?.origin != null) {
      if (intent._tag === "Message" && turn.origin !== "message") continue
      if (
        intent._tag !== "Message" &&
        (turn.origin !== "plugin" ||
          (turn.origin_plugin !== null &&
            turn.origin_plugin !== intent.payload.plugin) ||
          (turn.origin_label !== null &&
            turn.origin_label !== intent.payload.label))
      )
        continue
    }
    const terminalReconciliation = (settings.reconciliations ?? []).find(
      (reconciliation) =>
        reconciliation.table === "turns" && reconciliation.key === payload.key,
    )
    if (turn?.outcome != null && turn.turn_id === null) {
      resolvedPending.add(JSON.stringify(["cluster_messages", entry.rowKey]))
      continue
    }
    if (terminalReconciliation && turn?.turn_id === null) continue
    if (
      !terminalReconciliation &&
      (settings.reconciliations ?? []).some(
        (reconciliation) =>
          (reconciliation.table === "turns" &&
            reconciliation.key === payload.key) ||
          (reconciliation.table === "cluster_messages" &&
            reconciliation.key === entry.rowKey),
      )
    )
      continue
    if (
      source.steers.some(
        (steer) => steer.request_key === payload.key && steer.turn_id !== null,
      )
    ) {
      resolvedPending.add(JSON.stringify(["cluster_messages", entry.rowKey]))
      continue
    }
    const session =
      turn?.session_id === null || turn === null
        ? sessions.find(
            (session) =>
              session.source.thread === entry.entityId &&
              session.source.ended_at === null,
          )
        : sessions.find((session) => session.source.id === turn.session_id)
    if (!session?.target || !session.sourceChatSource || !session.threadId)
      continue
    if (
      (intent._tag === "Message" || intent._tag === "Plugin") &&
      connectorAssignments.get(intent.payload.connection)?.connectionId !==
        session.target.connectionId &&
      !(
        connectorAssignments.size === 0 &&
        settings.connector?.connectionId === session.target.connectionId
      )
    )
      continue
    if (
      intent._tag === "TimerRun" &&
      source.pendingIntents.some(
        (pending) =>
          pending.intent._tag === "Plugin" &&
          pending.intent.payload.key === payload.key,
      )
    )
      continue
    if (
      intent._tag === "Plugin" &&
      intent.payload.session !== undefined &&
      intent.payload.session !== session.source.id
    )
      continue
    if (
      intent._tag === "TimerRun" &&
      intent.payload.thread !== session.source.thread
    )
      continue
    let requestPayload: typeof Execution.RequestPayload.Type
    let prompt: string | undefined
    let timerRequest = false
    if (intent._tag === "Message") {
      const parsed = yield* Schema.decodeUnknownEffect(
        Schema.toCodecJson(ChatMessage.ChatMessage),
      )(intent.payload.message).pipe(Effect.result)
      if (parsed._tag === "Failure") continue
      const message = parsed.success
      if (
        ChatThread.toString(message.thread) !== session.source.thread ||
        message.author.id !== session.target.actorId ||
        message.author.isSelf ||
        intent.payload.key !==
          `message/${session.source.thread}/${message.id}` ||
        intent.payload.attachments.some(
          (id) =>
            !message.attachments.some((attachment) => attachment.id === id),
        )
      )
        continue
      const metadata = ChatSource.make({
        ...session.sourceChatSource,
        messageId: message.id,
        actorId: message.author.id,
        attachments: intent.payload.attachments,
      })
      requestPayload = {
        _tag: "Message",
        source: `chat:${session.target.connectionId}`,
        text: message.text,
        metadata,
      }
      prompt = message.text
    } else {
      const queued = source.pendingIntents.find(
        (pending) =>
          pending.intent._tag === "TimerRun" &&
          pending.intent.payload.key === payload.key,
      )?.intent
      const queuedRun = queued?._tag === "TimerRun" ? queued.payload : undefined
      let name: string | undefined
      let scheduledAt: number | undefined
      if (intent._tag === "TimerRun") {
        name = intent.payload.name
        scheduledAt = intent.payload.scheduledAt
      } else {
        name =
          intent.payload.timer?.name ??
          intent.payload.queuedFor ??
          queuedRun?.name
        scheduledAt =
          intent.payload.timer?.scheduledAt ?? queuedRun?.scheduledAt
        if (
          queuedRun &&
          (queuedRun.plugin !== intent.payload.plugin ||
            queuedRun.thread !== session.source.thread ||
            queuedRun.name !== name ||
            queuedRun.prompt !== intent.payload.prompt ||
            queuedRun.label !== intent.payload.label ||
            (queuedRun.mention ?? null) !== (intent.payload.mention ?? null) ||
            queuedRun.scheduledAt !== scheduledAt)
        )
          continue
      }
      if (name !== undefined) {
        timerRequest = true
        const admitted = yield* Schema.decodeUnknownEffect(TimerAdmitted)({
          run: {
            key: payload.key,
            machineId: session.machineId,
            plugin: intent.payload.plugin,
            thread: session.threadId,
            prompt: intent.payload.prompt,
            label: intent.payload.label,
            mention: intent.payload.mention ?? null,
          },
          occurrence:
            scheduledAt === undefined ? null : { revision: 1, scheduledAt },
        }).pipe(Effect.result)
        if (admitted._tag === "Failure") continue
        requestPayload = timerRequestPayload(name, admitted.success)
      } else {
        requestPayload = {
          _tag: "Plugin",
          plugin: intent.payload.plugin,
          input: {
            label: intent.payload.label,
            source: session.sourceChatSource,
            ...(intent.payload.mention === undefined
              ? {}
              : { mention: intent.payload.mention }),
          },
        }
      }
      prompt = intent.payload.prompt
    }
    const continuation =
      terminalReconciliation === undefined &&
      turn !== null &&
      turn.outcome === null
    if (
      (continuation && turn.turn_id === null) ||
      (!terminalReconciliation && !settings.quiescence && turn?.outcome == null)
    )
      continue
    const decoded = yield* Schema.decodeUnknownEffect(Execution.AdmitInput)({
      sessionId: session.source.id,
      requestKey: payload.key,
      turnId:
        turn?.turn_id ??
        (timerRequest ? payload.key : `import:${yield* sha256(payload.key)}`),
      payload: requestPayload,
      ...(prompt === undefined ? {} : { prompt }),
    }).pipe(Effect.result)
    if (decoded._tag === "Failure") continue
    const admission = decoded.success
    let disposition: "finished" | "cancelled" | "continuation" | "pending" =
      "pending"
    if (terminalReconciliation?.disposition === "confirmed-cancelled")
      disposition = "cancelled"
    else if (terminalReconciliation || turn?.outcome != null)
      disposition = "finished"
    else if (continuation) disposition = "continuation"
    executionRequests.push({
      admission,
      sourceRequestKey: payload.key,
      sourceTurn: turn,
      disposition,
    })
    if (disposition === "pending" || disposition === "continuation")
      pendingRequests.push({ admission, continuation })
    resolvedPending.add(JSON.stringify(["cluster_messages", entry.rowKey]))
    if (turn) resolvedPending.add(JSON.stringify(["turns", turn.request_key]))
    if (turn && continuation) {
      for (const job of cronJobs) {
        if (job.source.started?.turn === turn.turn_id)
          resolvedPending.add(
            JSON.stringify(["plugin_kv_cron", `${job.source.name}/started`]),
          )
      }
    }
  }
  const reconciliationKeys = new Set<string>()
  const reconciliations = settings.reconciliations ?? []
  for (const reconciliation of reconciliations) {
    const identity = JSON.stringify([reconciliation.table, reconciliation.key])
    const match = blockers.find(
      (blocker) =>
        blocker.table === reconciliation.table &&
        blocker.key === reconciliation.key,
    )
    if (
      reconciliationKeys.has(identity) ||
      !match ||
      ![
        "UnresolvedTurn",
        "BackgroundTasks",
        "PendingNotice",
        "PendingSteer",
        "PendingUpdate",
        "FrameworkPendingIntent",
        "CronReconciliation",
      ].includes(match.reason)
    )
      return yield* new ImportInvalid({ reason: "Classification" })
    reconciliationKeys.add(identity)
  }
  const unresolvedBlockers = blockers.filter(
    (blocker) =>
      !reconciliationKeys.has(JSON.stringify([blocker.table, blocker.key])) &&
      !resolvedPending.has(JSON.stringify([blocker.table, blocker.key])),
  )
  const sourceDigest = yield* sha256(text)
  const planDigest = yield* sha256(
    JSON.stringify({
      mappingVersion: 2,
      sourceDigest,
      settings,
    }),
  )
  const executionTableNames = new Set([
    "sessions",
    "session_messages",
    "turns",
    "steers",
    "prompts",
    "commands",
    "session_updates",
  ])
  const operationalTables = envelope.tables
    .filter((table) => mappedTables.has(table.name))
    .map((table) => ({
      table: table.name,
      rows:
        table.rowCount -
        (selected.historical.find((entry) => entry.table === table.name)
          ?.rows ?? 0),
    }))
  const executionTables = operationalTables.filter((table) =>
    executionTableNames.has(table.table),
  )
  const applicationTables = operationalTables.filter(
    (table) => !executionTableNames.has(table.table),
  )
  return {
    version: 1,
    sourceDigest,
    planDigest,
    settings,
    envelope,
    source,
    workspace,
    scoped,
    connections,
    sessions,
    timers,
    cronJobs,
    operationalTables,
    executionTables,
    applicationTables,
    historicalTables: [
      ...envelope.tables
        .filter((table) => !mappedTables.has(table.name))
        .map((table) => ({ table: table.name, rows: table.rowCount })),
      ...selected.historical,
    ],
    reconciliations,
    pendingIntents,
    pendingRequests,
    executionRequests,
    queuedRuns,
    timerTargets,
    blockers: unresolvedBlockers,
    sourceReady: unresolvedBlockers.length === 0,
  }
})

function retainedFor(envelope: ExportEnvelope, table: string): RetainedArchive {
  return {
    table,
    expectedSql:
      envelope.schema.find(
        (entry) => entry.type === "table" && entry.name === table,
      )?.sql ?? null,
    disposition: "retained-archive",
    reason: "Source evidence retained alongside verified operational decoding",
  }
}

export type ImportPlan = Effect.Success<ReturnType<typeof planImport>>
