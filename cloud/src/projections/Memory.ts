import { and, eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { Context, DateTime, Effect, Layer, Match, Schema } from "effect"
import * as P from "../persistence/Model.ts"
import { PluginStore } from "../persistence/PluginStore.ts"
import { pluginRecords } from "../persistence/schema.ts"
import { D1Binding } from "../storage/D1.ts"
import { Notes } from "../workspace/Notes.ts"
import { Identifier as WorkspaceIdentifier } from "../workspace/TodoModel.ts"
import { WorkspaceStore, type Workspace } from "../workspace/WorkspaceStore.ts"
import * as M from "./MemoryModel.ts"

const ScopeRow = Schema.Struct({
  workspaceId: P.Identifier,
  scopeKind: Schema.Literals(["Workspace", "Machine"]),
  scopeOwner: P.Identifier,
})

const noteDocumentPrefix = "chad-note:"
const manualDocumentPattern = /^chad-manual\/([^/]+)\//

const escapeRegExp = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const payloadText = (value: P.Payload | null): Effect.Effect<string | null> => {
  if (value === null) return Effect.succeed(null)
  if (value._tag === "Json") {
    return Effect.succeed(
      typeof value.content === "string"
        ? value.content
        : JSON.stringify(value.content),
    )
  }
  return Schema.decodeEffect(Schema.Uint8ArrayFromBase64)(value.base64).pipe(
    Effect.map((bytes) => new TextDecoder("utf-8").decode(bytes)),
    Effect.orElseSucceed(() => null),
  )
}

const commandTargetId = (command: M.MemoryCommand): string =>
  Match.value(command).pipe(
    Match.tagsExhaustive({
      AddMemory: (cmd) => cmd.documentId,
      KeepMemory: (cmd) => cmd.memoryId,
      UnkeepMemory: (cmd) => cmd.memoryId,
      RetractMemory: (cmd) => cmd.memoryId,
      EndMemory: (cmd) => cmd.memoryId,
      ReopenMemory: (cmd) => cmd.memoryId,
      ForgetMemory: (cmd) => cmd.memoryId,
      SyncNote: (cmd) => cmd.noteId,
      UnsyncNote: (cmd) => cmd.noteId,
    }),
  )

const buildKnownProjects = (
  workspace: Workspace,
  documents: ReadonlyArray<M.RawMemoryDocument>,
): ReadonlyArray<string> => {
  const projects = new Set<string>()
  for (const task of workspace.tasks) {
    if (task.project !== null) projects.add(task.project)
  }
  for (const note of workspace.notes) {
    if (note.project !== null) projects.add(note.project)
  }
  for (const project of workspace.catalog.projects) {
    if (Schema.is(WorkspaceIdentifier)(project.id)) projects.add(project.id)
    if (Schema.is(WorkspaceIdentifier)(project.name)) projects.add(project.name)
  }
  for (const doc of documents) {
    const match = manualDocumentPattern.exec(doc.documentId)
    if (match?.[1] !== undefined && Schema.is(WorkspaceIdentifier)(match[1])) {
      projects.add(match[1])
    }
  }
  return [...projects].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

const buildProjectMatchers = (knownProjects: ReadonlyArray<string>) =>
  [...knownProjects]
    .sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0))
    .map((project) => ({
      project,
      pattern: new RegExp(
        `(?<![a-z0-9-])${escapeRegExp(project)}(?![a-z0-9-])`,
        "i",
      ),
    }))

const enrichMemories = (
  memories: ReadonlyArray<M.RawMemoryItem>,
  workspace: Workspace,
  knownProjects: ReadonlyArray<string>,
): ReadonlyArray<M.EnrichedMemoryItem> => {
  const notesById = new Map(workspace.notes.map((note) => [note.id, note]))
  const matchers = buildProjectMatchers(knownProjects)
  return memories.map((memory) => {
    const rawNoteId =
      memory.documentId !== null &&
      memory.documentId.startsWith(noteDocumentPrefix)
        ? memory.documentId.slice(noteDocumentPrefix.length)
        : ""
    const sourceNoteId = rawNoteId.length > 0 ? rawNoteId : null
    const liveNote =
      sourceNoteId === null ? undefined : notesById.get(sourceNoteId)
    const sourceNoteTitle = liveNote?.title ?? null

    let project: string | null = null
    if (liveNote !== undefined && liveNote.project !== null) {
      project = liveNote.project
    } else if (memory.documentId !== null) {
      const manualMatch = manualDocumentPattern.exec(memory.documentId)
      if (manualMatch?.[1] !== undefined) {
        project = manualMatch[1]
      }
    }
    if (project === null) {
      for (const matcher of matchers) {
        if (matcher.pattern.test(memory.sentence)) {
          project = matcher.project
          break
        }
      }
    }

    return {
      ...memory,
      sourceNoteId,
      sourceNoteTitle,
      project,
    }
  })
}

const buildSyncedNotes = (
  documents: ReadonlyArray<M.RawMemoryDocument>,
  unsettledCommands: ReadonlyArray<M.MemoryCommand>,
): ReadonlyArray<M.SyncedNoteStatus> => {
  const activeDocs = new Map<string, M.RawMemoryDocument>()
  for (const doc of documents) {
    if (doc.gone !== null || !doc.documentId.startsWith(noteDocumentPrefix)) {
      continue
    }
    const noteId = doc.documentId.slice(noteDocumentPrefix.length)
    if (noteId.length === 0) continue
    activeDocs.set(noteId, doc)
  }

  const pendingByNoteId = new Map<string, M.SyncedNotePending>()
  for (const command of unsettledCommands) {
    if (command._tag === "SyncNote") {
      pendingByNoteId.set(command.noteId, "sync")
    } else if (command._tag === "UnsyncNote") {
      pendingByNoteId.set(command.noteId, "unsync")
    }
  }

  const noteIds = new Set<string>([
    ...activeDocs.keys(),
    ...pendingByNoteId.keys(),
  ])
  return [...noteIds]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((noteId) => {
      const doc = activeDocs.get(noteId)
      return {
        noteId,
        documentId: doc?.documentId ?? `${noteDocumentPrefix}${noteId}`,
        chunks: doc?.chunks ?? 0,
        queued: doc?.queued ?? 0,
        failed: doc?.failed ?? 0,
        memories: doc?.memories ?? 0,
        syncedAt: doc?.ingestedAt ?? "",
        pending: pendingByNoteId.get(noteId) ?? null,
      }
    })
}

const commandForAction = (
  action: M.MemoryActionKind,
  id: string,
  createdAt: number,
  memoryId: string,
): M.MemoryCommand =>
  Match.value(action).pipe(
    Match.when("keep", (): M.MemoryCommand => ({
      _tag: "KeepMemory",
      id,
      createdAt,
      memoryId,
    })),
    Match.when("unkeep", (): M.MemoryCommand => ({
      _tag: "UnkeepMemory",
      id,
      createdAt,
      memoryId,
    })),
    Match.when("retract", (): M.MemoryCommand => ({
      _tag: "RetractMemory",
      id,
      createdAt,
      memoryId,
    })),
    Match.when("end", (): M.MemoryCommand => ({
      _tag: "EndMemory",
      id,
      createdAt,
      memoryId,
    })),
    Match.when("reopen", (): M.MemoryCommand => ({
      _tag: "ReopenMemory",
      id,
      createdAt,
      memoryId,
    })),
    Match.when("forget", (): M.MemoryCommand => ({
      _tag: "ForgetMemory",
      id,
      createdAt,
      memoryId,
    })),
    Match.exhaustive,
  )

export class MemoryProjection extends Context.Service<
  MemoryProjection,
  {
    readonly snapshot: Effect.Effect<M.MemorySnapshot, M.MemoryProjectionError>
    readonly addMemory: (
      input: M.AddMemoryInput,
    ) => Effect.Effect<M.CommandAccepted, M.MemoryProjectionError>
    readonly memoryAction: (
      input: M.MemoryActionInput,
    ) => Effect.Effect<M.CommandAccepted, M.MemoryProjectionError>
    readonly syncNote: (
      input: M.NoteTargetInput,
    ) => Effect.Effect<M.CommandAccepted, M.MemoryProjectionError>
    readonly unsyncNote: (
      input: M.NoteTargetInput,
    ) => Effect.Effect<M.CommandAccepted, M.MemoryProjectionError>
  }
>()("chad/cloud/projections/MemoryProjection") {
  static readonly layer = Layer.effect(
    MemoryProjection,
    Effect.gen(function* () {
      const db = drizzle(yield* D1Binding)
      const store = yield* PluginStore
      const workspaceStore = yield* WorkspaceStore
      const notes = yield* Notes

      const discoverActive = Effect.fn("MemoryProjection.discoverActive")(
        function* () {
          const rows = yield* Effect.tryPromise({
            try: () =>
              db
                .select({
                  workspaceId: pluginRecords.workspaceId,
                  scopeKind: pluginRecords.scopeKind,
                  scopeOwner: pluginRecords.scopeOwner,
                })
                .from(pluginRecords)
                .where(
                  and(
                    eq(pluginRecords.plugin, M.AsphodelPlugin),
                    eq(pluginRecords.key, M.SnapshotKey),
                  ),
                )
                .limit(32),
            catch: () => new M.MemoryProjectionError({ reason: "unavailable" }),
          })
          const scopes = yield* Schema.decodeUnknownEffect(
            Schema.Array(ScopeRow),
          )(rows).pipe(
            Effect.mapError(
              () => new M.MemoryProjectionError({ reason: "unavailable" }),
            ),
          )
          if (scopes.length === 0) {
            return yield* new M.MemoryProjectionError({
              reason: "not_configured",
            })
          }

          let best: {
            readonly scope: P.Scope
            readonly snapshot: M.RawMemorySnapshot
          } | null = null
          for (const row of scopes) {
            const scope: P.Scope =
              row.scopeKind === "Machine"
                ? {
                    _tag: "Machine",
                    workspaceId: row.workspaceId,
                    machineId: row.scopeOwner,
                  }
                : { _tag: "Workspace", workspaceId: row.workspaceId }
            const record = yield* store
              .get({ scope, plugin: M.AsphodelPlugin, key: M.SnapshotKey })
              .pipe(
                Effect.mapError(
                  () => new M.MemoryProjectionError({ reason: "unavailable" }),
                ),
              )
            if (record === null || record.value === null) continue
            const text = yield* payloadText(record.value)
            if (text === null) continue
            const parsed = yield* Schema.decodeUnknownEffect(
              Schema.fromJsonString(M.RawMemorySnapshot),
            )(text).pipe(
              Effect.mapError(
                () => new M.MemoryProjectionError({ reason: "unavailable" }),
              ),
            )
            if (best === null || parsed.syncedAt >= best.snapshot.syncedAt) {
              best = { scope, snapshot: parsed }
            }
          }
          if (best === null) {
            return yield* new M.MemoryProjectionError({
              reason: "not_configured",
            })
          }
          return best
        },
      )

      const readCommands = Effect.fnUntraced(function* (scope: P.Scope) {
        const record = yield* store
          .get({ scope, plugin: M.AsphodelPlugin, key: M.CommandsKey })
          .pipe(
            Effect.mapError(
              () => new M.MemoryProjectionError({ reason: "unavailable" }),
            ),
          )
        if (record === null || record.value === null) {
          return {
            revision: record?.revision ?? 0,
            commands: [] as ReadonlyArray<M.MemoryCommand>,
          }
        }
        const text = yield* payloadText(record.value)
        if (text === null) {
          return yield* new M.MemoryProjectionError({ reason: "unavailable" })
        }
        const envelope = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(M.MemoryCommandEnvelope),
        )(text).pipe(
          Effect.mapError(
            () => new M.MemoryProjectionError({ reason: "unavailable" }),
          ),
        )
        return {
          revision: record.revision,
          commands: envelope.commands,
        }
      })

      const readResults = Effect.fnUntraced(function* (scope: P.Scope) {
        const record = yield* store
          .get({ scope, plugin: M.AsphodelPlugin, key: M.ResultsKey })
          .pipe(
            Effect.mapError(
              () => new M.MemoryProjectionError({ reason: "unavailable" }),
            ),
          )
        if (record === null || record.value === null) {
          return [] as ReadonlyArray<M.MemoryCommandResult>
        }
        const text = yield* payloadText(record.value)
        if (text === null) {
          return yield* new M.MemoryProjectionError({ reason: "unavailable" })
        }
        const envelope = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(M.MemoryResultEnvelope),
        )(text).pipe(
          Effect.mapError(
            () => new M.MemoryProjectionError({ reason: "unavailable" }),
          ),
        )
        return envelope.results
      })

      const nextId = Effect.try({
        try: () => crypto.randomUUID(),
        catch: () => new M.MemoryProjectionError({ reason: "unavailable" }),
      })

      const enqueueCommand = Effect.fn("MemoryProjection.enqueueCommand")(
        function* (command: M.MemoryCommand) {
          const { scope } = yield* discoverActive()
          for (let attempt = 0; attempt < M.MaxCasRetries; attempt++) {
            const results = yield* readResults(scope)
            const settledIds = new Set(results.map((result) => result.id))
            const current = yield* readCommands(scope)
            const now = DateTime.toEpochMillis(yield* DateTime.now)
            const pruned = current.commands.filter(
              (existing) =>
                !settledIds.has(existing.id) &&
                now - existing.createdAt <= M.CommandPruneAgeMs,
            )
            if (pruned.length >= M.MaxPendingCommands) {
              return yield* new M.MemoryProjectionError({ reason: "capacity" })
            }
            const nextEnvelope: M.MemoryCommandEnvelope = {
              version: 1,
              commands: [...pruned, command],
            }
            const outcome = yield* store
              .compareAndSet({
                scope,
                plugin: M.AsphodelPlugin,
                key: M.CommandsKey,
                expectedRevision: current.revision,
                value: { _tag: "Json", content: JSON.stringify(nextEnvelope) },
                provenance: {
                  sourceStore: "cloud-memory",
                  sourceKey: M.CommandsKey,
                  sourceVersion: "1",
                  importId: null,
                },
              })
              .pipe(
                Effect.as("committed" as const),
                Effect.catchTag("PersistenceError", (error) => {
                  if (error.reason === "conflict") {
                    return Effect.succeed("conflict" as const)
                  }
                  return Effect.fail(
                    new M.MemoryProjectionError({ reason: "unavailable" }),
                  )
                }),
              )
            if (outcome === "committed") {
              return { commandId: command.id, status: "queued" as const }
            }
          }
          return yield* new M.MemoryProjectionError({ reason: "unavailable" })
        },
      )

      const snapshot = Effect.gen(function* () {
        const { scope, snapshot: raw } = yield* discoverActive()
        const { commands } = yield* readCommands(scope)
        const results = yield* readResults(scope)
        const workspace = yield* workspaceStore.read.pipe(
          Effect.mapError(
            () => new M.MemoryProjectionError({ reason: "unavailable" }),
          ),
        )
        const now = DateTime.toEpochMillis(yield* DateTime.now)
        const freshness: M.MemoryFreshness =
          now < raw.syncedAt || now - raw.syncedAt > M.StaleAfterMs
            ? "stale"
            : "fresh"

        const settledIds = new Set(results.map((result) => result.id))
        const unsettled = commands.filter(
          (command) => !settledIds.has(command.id),
        )
        const knownProjects = buildKnownProjects(workspace, raw.documents)
        const memories = enrichMemories(raw.memories, workspace, knownProjects)
        const syncedNotes = buildSyncedNotes(raw.documents, unsettled)
        const pendingCommands: ReadonlyArray<M.PendingCommandSummary> =
          unsettled.map((command) => ({
            id: command.id,
            kind: command._tag,
            targetId: commandTargetId(command),
            createdAt: command.createdAt,
          }))
        const recentResults = [...results].sort(
          (a, b) => b.finishedAt - a.finishedAt,
        )

        return {
          version: raw.version,
          bank: raw.bank,
          syncedAt: raw.syncedAt,
          now,
          freshness,
          health: raw.health,
          counts: raw.counts,
          models: raw.models,
          memories,
          documents: raw.documents,
          knownProjects,
          syncedNotes,
          pendingCommands,
          recentResults,
        } satisfies M.MemorySnapshot
      }).pipe(Effect.withSpan("MemoryProjection.snapshot"))

      const addMemory = Effect.fn("MemoryProjection.addMemory")(function* (
        raw: M.AddMemoryInput,
      ) {
        const input = yield* Schema.decodeUnknownEffect(M.AddMemoryInput, {
          onExcessProperty: "error",
        })(raw).pipe(
          Effect.mapError(
            () => new M.MemoryProjectionError({ reason: "invalid_input" }),
          ),
        )
        const id = yield* nextId
        const nowDt = yield* DateTime.now
        const createdAt = DateTime.toEpochMillis(nowDt)
        const referenceDate =
          input.referenceDate ?? DateTime.formatIsoDateUtc(nowDt)
        const documentId =
          input.project !== null
            ? `chad-manual/${input.project}/${id}`
            : `chad-manual/${id}`
        return yield* enqueueCommand({
          _tag: "AddMemory",
          id,
          createdAt,
          documentId,
          text: input.text,
          referenceDate,
          project: input.project,
        })
      })

      const memoryAction = Effect.fn("MemoryProjection.memoryAction")(
        function* (raw: M.MemoryActionInput) {
          const input = yield* Schema.decodeUnknownEffect(M.MemoryActionInput, {
            onExcessProperty: "error",
          })(raw).pipe(
            Effect.mapError(
              () => new M.MemoryProjectionError({ reason: "invalid_input" }),
            ),
          )
          const id = yield* nextId
          const createdAt = DateTime.toEpochMillis(yield* DateTime.now)
          return yield* enqueueCommand(
            commandForAction(input.action, id, createdAt, input.memoryId),
          )
        },
      )

      const syncNote = Effect.fn("MemoryProjection.syncNote")(function* (
        raw: M.NoteTargetInput,
      ) {
        const input = yield* Schema.decodeUnknownEffect(M.NoteTargetInput, {
          onExcessProperty: "error",
        })(raw).pipe(
          Effect.mapError(
            () => new M.MemoryProjectionError({ reason: "invalid_input" }),
          ),
        )
        const note = yield* notes.get({ id: input.noteId }).pipe(
          Effect.mapError((error) =>
            Match.value(error.reason).pipe(
              Match.when(
                "not_found",
                () => new M.MemoryProjectionError({ reason: "not_found" }),
              ),
              Match.when(
                "invalid_input",
                () => new M.MemoryProjectionError({ reason: "invalid_input" }),
              ),
              Match.orElse(
                () => new M.MemoryProjectionError({ reason: "unavailable" }),
              ),
            ),
          ),
        )
        if (note.state === "archived") {
          return yield* new M.MemoryProjectionError({ reason: "conflict" })
        }
        const id = yield* nextId
        const createdAt = DateTime.toEpochMillis(yield* DateTime.now)
        return yield* enqueueCommand({
          _tag: "SyncNote",
          id,
          createdAt,
          noteId: note.id,
          title: note.title,
          body: note.body,
          project: note.project,
          updatedAt: note.updatedAt,
        })
      })

      const unsyncNote = Effect.fn("MemoryProjection.unsyncNote")(function* (
        raw: M.NoteTargetInput,
      ) {
        const input = yield* Schema.decodeUnknownEffect(M.NoteTargetInput, {
          onExcessProperty: "error",
        })(raw).pipe(
          Effect.mapError(
            () => new M.MemoryProjectionError({ reason: "invalid_input" }),
          ),
        )
        const id = yield* nextId
        const createdAt = DateTime.toEpochMillis(yield* DateTime.now)
        return yield* enqueueCommand({
          _tag: "UnsyncNote",
          id,
          createdAt,
          noteId: input.noteId,
        })
      })

      return MemoryProjection.of({
        snapshot,
        addMemory,
        memoryAction,
        syncNote,
        unsyncNote,
      })
    }),
  )
}
