// Dashboard projection and command queue for the bundled asphodel plugin. Publishes a snapshot of the daemon's health,
// counts, mental models, recent memories and ingested documents into the plugin's KV store, and executes queued memory
// commands written to the store by the dashboard.
import {
  Clock,
  DateTime,
  type Duration,
  Effect,
  Match,
  Option,
  Result,
  Schema,
} from "effect"
import type { KeyValueStore } from "effect/persistence"
import * as Client from "./Client.ts"

export const snapshotKey = "asphodel/snapshot/v1"
export const commandsKey = "asphodel/commands/v1"
export const resultsKey = "asphodel/results/v1"

const maxMemoryPages = 3
const maxMemories = 500
const memoryPageSize = 200
const documentPageSize = 200
const maxResults = 50

export const HealthSnapshot = Schema.Struct({
  ready: Schema.Boolean,
  version: Schema.String,
  queued: Schema.Number,
  failedChunks: Schema.Number,
  failedRefreshes: Schema.Number,
  attention: Schema.Array(Schema.String),
  llmRetrying: Schema.Array(Client.LlmRetrying),
  llmConfigured: Schema.Boolean,
  purgeState: Client.PurgeState,
  lastSweepAt: Schema.NullOr(Schema.String),
  lastBackupAt: Schema.NullOr(Schema.String),
})

export const CountsSnapshot = Schema.Struct({
  live: Schema.Number,
  ended: Schema.Number,
  retracted: Schema.Number,
  superseded: Schema.Number,
  forgetting: Schema.Number,
  kept: Schema.Number,
  turns: Schema.Number,
  documents: Schema.Number,
})

export const ModelSnapshot = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  question: Schema.String,
  entity: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
  answer: Schema.NullOr(Schema.String),
  cites: Schema.Array(Schema.String),
  lastRefreshedAt: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(Schema.String),
  lastErrorAt: Schema.NullOr(Schema.String),
})

export const MemorySnapshot = Schema.Struct({
  id: Schema.String,
  sentence: Schema.String,
  kind: Client.MemoryKind,
  phase: Schema.String,
  status: Client.MemoryStatus,
  significance: Client.Significance,
  observedAt: Schema.String,
  createdAt: Schema.String,
  source: Schema.String,
  sourceKind: Client.SourceKind,
  documentId: Schema.NullOr(Schema.String),
  sessionId: Schema.NullOr(Schema.String),
  supersededBy: Schema.NullOr(Schema.String),
  endedBy: Schema.NullOr(Schema.String),
  strength: Schema.NullOr(Schema.Number),
  recallable: Schema.Boolean,
})

export const DocumentSnapshot = Schema.Struct({
  id: Schema.String,
  documentId: Schema.String,
  observedAt: Schema.String,
  ingestedAt: Schema.String,
  chunks: Schema.Number,
  queued: Schema.Number,
  failed: Schema.Number,
  memories: Schema.Number,
  gone: Schema.NullOr(Schema.String),
})

export const RawMemorySnapshot = Schema.Struct({
  version: Schema.Literal(1),
  bank: Schema.String,
  syncedAt: Schema.Number,
  health: HealthSnapshot,
  counts: CountsSnapshot,
  models: Schema.Array(ModelSnapshot),
  memories: Schema.Array(MemorySnapshot),
  documents: Schema.Array(DocumentSnapshot),
})
export type RawMemorySnapshot = typeof RawMemorySnapshot.Type

export const MemoryCommand = Schema.TaggedUnion({
  AddMemory: {
    id: Schema.String,
    createdAt: Schema.Number,
    documentId: Schema.String,
    text: Schema.String,
    referenceDate: Schema.String,
    project: Schema.NullOr(Schema.String),
  },
  KeepMemory: {
    id: Schema.String,
    createdAt: Schema.Number,
    memoryId: Schema.String,
  },
  UnkeepMemory: {
    id: Schema.String,
    createdAt: Schema.Number,
    memoryId: Schema.String,
  },
  RetractMemory: {
    id: Schema.String,
    createdAt: Schema.Number,
    memoryId: Schema.String,
  },
  EndMemory: {
    id: Schema.String,
    createdAt: Schema.Number,
    memoryId: Schema.String,
  },
  ReopenMemory: {
    id: Schema.String,
    createdAt: Schema.Number,
    memoryId: Schema.String,
  },
  ForgetMemory: {
    id: Schema.String,
    createdAt: Schema.Number,
    memoryId: Schema.String,
  },
  SyncNote: {
    id: Schema.String,
    createdAt: Schema.Number,
    noteId: Schema.String,
    title: Schema.String,
    body: Schema.String,
    project: Schema.NullOr(Schema.String),
    updatedAt: Schema.Number,
  },
  UnsyncNote: {
    id: Schema.String,
    createdAt: Schema.Number,
    noteId: Schema.String,
  },
})
export type MemoryCommand = typeof MemoryCommand.Type

export const MemoryCommandQueue = Schema.Struct({
  version: Schema.Literal(1),
  commands: Schema.Array(MemoryCommand),
})

export const MemoryCommandResult = Schema.Struct({
  id: Schema.String,
  status: Schema.Literals(["applied", "failed"]),
  finishedAt: Schema.Number,
  error: Schema.NullOr(Schema.String),
})
export type MemoryCommandResult = typeof MemoryCommandResult.Type

export const MemoryCommandResults = Schema.Struct({
  version: Schema.Literal(1),
  results: Schema.Array(MemoryCommandResult),
})

const CommandQueueJson = Schema.fromJsonString(MemoryCommandQueue)
const CommandResultsJson = Schema.fromJsonString(MemoryCommandResults)

const referenceDateFor = (epochMillis: number, timezone: string): string => {
  const zoned = DateTime.makeZoned(epochMillis, { timeZone: timezone })
  if (Option.isSome(zoned)) return DateTime.formatIsoDate(zoned.value)
  const utc = DateTime.make(epochMillis)
  return Option.isSome(utc)
    ? DateTime.formatIsoDateUtc(utc.value)
    : "1970-01-01"
}

const isLlmConfigured = (config: typeof Client.DaemonConfig.Type): boolean => {
  if (config.fake_llm) return true
  if (config.llm === null) return false
  if (config.llm.auth === "api_key") {
    const tuning = config.tuning?.llm
    if (tuning === undefined) return true
    return (
      typeof tuning.model === "string" &&
      tuning.model.length > 0 &&
      typeof tuning.endpoint === "string" &&
      tuning.endpoint.length > 0
    )
  }
  return config.llm.logged_in ?? true
}

const sanitizeError = (error: Client.DaemonFailure): string =>
  Match.value(error).pipe(
    Match.tagsExhaustive({
      DaemonUnavailable: () => "daemon_unavailable",
      DaemonInvalid: () => "daemon_invalid",
      DaemonError: ({ status }) => `daemon_error_${status}`,
    }),
  )

export interface Dependencies {
  readonly name: string
  readonly bankName: string
  readonly timezone: string
  readonly store: KeyValueStore.KeyValueStore
  readonly ensureBank: (
    timeout: Duration.Input,
  ) => Effect.Effect<void, Client.DaemonFailure>
  readonly ok: <A>(
    method: Client.Method,
    path: string,
    answer: Client.Answer<A>,
    options: Client.Options,
  ) => Effect.Effect<A, Client.DaemonFailure>
  readonly bank: <A>(
    method: "GET" | "POST",
    path: string,
    answer: Client.Answer<A>,
    options: Client.Options,
  ) => Effect.Effect<A, Client.DaemonFailure>
}

export const make = (deps: Dependencies) => {
  const { name, bankName, timezone, store, ensureBank, ok, bank } = deps

  const collectSnapshot: Effect.Effect<void> = Effect.gen(function* () {
    yield* ensureBank("10 seconds")
    const status = yield* ok("GET", "/status", Client.Status, {
      timeout: "10 seconds",
    })
    const daemonConfig = yield* ok("GET", "/config", Client.DaemonConfig, {
      timeout: "10 seconds",
    })
    const banks = yield* ok("GET", "/banks", Client.Banks, {
      timeout: "10 seconds",
    })
    const modelList = yield* bank("GET", "/models", Client.ModelList, {
      timeout: "10 seconds",
    })
    const memories: Array<Client.MemorySummary> = []
    let cursor: string | null = null
    for (
      let page = 0;
      page < maxMemoryPages && memories.length < maxMemories;
      page++
    ) {
      const query: Record<string, string> = {
        limit: String(memoryPageSize),
        sort: "created",
      }
      if (cursor !== null) query["cursor"] = cursor
      const result = yield* bank("GET", "/memories", Client.MemoryPage, {
        query,
        timeout: "10 seconds",
      })
      memories.push(...result.memories)
      cursor = result.next_cursor
      if (cursor === null) break
    }
    const sources = yield* bank("GET", "/sources", Client.SourcePage, {
      query: { kind: "document", limit: String(documentPageSize) },
      timeout: "10 seconds",
    })
    const syncedAt = yield* Clock.currentTimeMillis
    const bankStatus = status.banks[bankName]
    const overview = banks.banks.find((item) => item.name === bankName)
    const snapshot: RawMemorySnapshot = {
      version: 1,
      bank: bankName,
      syncedAt,
      health: {
        ready: true,
        version: status.version,
        queued: bankStatus?.queued ?? 0,
        failedChunks: bankStatus?.failed_chunks ?? 0,
        failedRefreshes: bankStatus?.failed_refreshes ?? 0,
        attention: [...status.attention],
        llmRetrying: status.llm_retrying.map((item) => ({
          caller: item.caller,
          since: item.since,
          attempts: item.attempts,
          error: item.error,
        })),
        llmConfigured: isLlmConfigured(daemonConfig),
        purgeState: status.purge.state,
        lastSweepAt: status.last_sweep?.completed_at ?? null,
        lastBackupAt: status.last_backup_at,
      },
      counts: {
        live: overview?.memories.live ?? 0,
        ended: overview?.memories.ended ?? 0,
        retracted: overview?.memories.retracted ?? 0,
        superseded: overview?.memories.superseded ?? 0,
        forgetting: overview?.memories.forgetting ?? 0,
        kept: overview?.kept ?? 0,
        turns: overview?.sources.turns ?? 0,
        documents: overview?.sources.documents ?? 0,
      },
      models: modelList.models.map((model) => ({
        id: model.id,
        name: model.name,
        question: model.question,
        entity: model.entity,
        enabled: model.enabled,
        answer: model.answer,
        cites: [...model.cites],
        lastRefreshedAt: model.last_refreshed_at,
        lastError: model.last_error,
        lastErrorAt: model.last_error_at,
      })),
      memories: memories.slice(0, maxMemories).map((memory) => ({
        id: memory.id,
        sentence: memory.sentence,
        kind: memory.kind,
        phase: memory.phase ?? "",
        status: memory.status,
        significance: {
          extracted: memory.significance.extracted,
          owner: memory.significance.owner,
          effective: memory.significance.effective,
          value: memory.significance.value,
        },
        observedAt: memory.observed_at,
        createdAt: memory.created_at,
        source: memory.source,
        sourceKind: memory.source_kind,
        documentId: memory.document_id,
        sessionId: memory.session_id,
        supersededBy: memory.superseded_by,
        endedBy: memory.ended_by,
        strength: memory.strength,
        recallable: memory.recallable,
      })),
      documents: sources.sources.map((doc) => ({
        id: doc.id,
        documentId: doc.document_id ?? doc.id,
        observedAt: doc.observed_at,
        ingestedAt: doc.ingested_at,
        chunks: doc.chunks,
        queued: doc.queued,
        failed: doc.failed,
        memories: doc.memories,
        gone: doc.gone?.reason ?? null,
      })),
    }
    yield* store.set(snapshotKey, JSON.stringify(snapshot))
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning(`${name}: snapshot sync failed (${error._tag})`),
    ),
  )

  const executeCommand = (
    command: MemoryCommand,
  ): Effect.Effect<unknown, Client.DaemonFailure> =>
    Match.value(command).pipe(
      Match.tagsExhaustive({
        AddMemory: (cmd) =>
          bank("POST", "/documents", Client.Ingested, {
            body: {
              document_id: cmd.documentId,
              text: cmd.project
                ? `Project: ${cmd.project}\n\n${cmd.text}`
                : cmd.text,
              reference_date: cmd.referenceDate,
              reference_date_exact: true,
              timezone,
            },
            timeout: "10 seconds",
          }),
        SyncNote: (cmd) =>
          bank("POST", "/documents", Client.Ingested, {
            body: {
              document_id: `chad-note:${cmd.noteId}`,
              text: `# ${cmd.title}${cmd.project ? `\nProject: ${cmd.project}` : ""}\n\n${cmd.body}`,
              reference_date: referenceDateFor(cmd.updatedAt, timezone),
              reference_date_exact: true,
              timezone,
            },
            timeout: "10 seconds",
          }),
        UnsyncNote: (cmd) =>
          bank("POST", "/documents/remove", Client.DocumentRemoved, {
            body: { document_id: `chad-note:${cmd.noteId}` },
            timeout: "10 seconds",
          }),
        KeepMemory: (cmd) =>
          bank("POST", "/keep", Client.Kept, {
            body: { ids: [cmd.memoryId] },
            timeout: "10 seconds",
          }),
        UnkeepMemory: (cmd) =>
          bank("POST", "/unkeep", Client.Unkept, {
            body: { ids: [cmd.memoryId] },
            timeout: "10 seconds",
          }),
        ForgetMemory: (cmd) =>
          bank("POST", "/forget", Client.Forgotten, {
            body: { ids: [cmd.memoryId] },
            timeout: "10 seconds",
          }),
        RetractMemory: (cmd) =>
          bank(
            "POST",
            `/memories/${encodeURIComponent(cmd.memoryId)}/retract`,
            Client.Retracted,
            { timeout: "10 seconds" },
          ),
        EndMemory: (cmd) =>
          bank(
            "POST",
            `/memories/${encodeURIComponent(cmd.memoryId)}/end`,
            Client.Ended,
            { timeout: "10 seconds" },
          ),
        ReopenMemory: (cmd) =>
          bank(
            "POST",
            `/memories/${encodeURIComponent(cmd.memoryId)}/reopen`,
            Client.Reopened,
            { timeout: "10 seconds" },
          ),
      }),
    )

  const processCommands: Effect.Effect<void> = Effect.gen(function* () {
    const rawQueue = yield* store.get(commandsKey)
    if (rawQueue === undefined) return
    const queue = yield* Schema.decodeEffect(CommandQueueJson)(rawQueue)
    if (queue.commands.length === 0) return

    const rawResults = yield* store.get(resultsKey)
    const existingResults: ReadonlyArray<MemoryCommandResult> =
      rawResults === undefined
        ? []
        : yield* Schema.decodeEffect(CommandResultsJson)(rawResults).pipe(
            Effect.map((decoded) => decoded.results),
            Effect.orElseSucceed(() => []),
          )
    const seen = new Set(existingResults.map((entry) => entry.id))
    const pending = queue.commands.filter((command) => !seen.has(command.id))
    if (pending.length === 0) return

    const nextResults: Array<MemoryCommandResult> = [...existingResults]
    for (const command of pending) {
      if (seen.has(command.id)) continue
      seen.add(command.id)
      const outcome = yield* Effect.result(executeCommand(command))
      const finishedAt = yield* Clock.currentTimeMillis
      if (Result.isSuccess(outcome)) {
        nextResults.push({
          id: command.id,
          status: "applied",
          finishedAt,
          error: null,
        })
      } else {
        nextResults.push({
          id: command.id,
          status: "failed",
          finishedAt,
          error: sanitizeError(outcome.failure),
        })
      }
    }
    yield* store.set(
      resultsKey,
      JSON.stringify({
        version: 1,
        results: nextResults.slice(-maxResults),
      }),
    )
    yield* collectSnapshot
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning(`${name}: command poll failed (${error._tag})`),
    ),
  )

  return { collectSnapshot, processCommands }
}
