import { env } from "cloudflare:workers"
import { Clock, DateTime, Effect, Layer, Redacted, Ref, Schema } from "effect"
import { expect, it } from "vitest"
import {
  AccessTokens,
  Authentication,
  AuthenticationError,
  CredentialCrypto,
} from "../src/auth/Authentication.ts"
import { CredentialCryptoLive } from "../src/auth/Crypto.ts"
import { MachineCredentialsLive } from "../src/auth/Machines.ts"
import { layerD1 } from "../src/execution/D1.ts"
import * as P from "../src/execution/Protocol.ts"
import { ExecutionRuntime, Machines } from "../src/execution/Services.ts"
import { serveAssets } from "../src/http/Assets.ts"
import * as Persistence from "../src/persistence/Live.ts"
import { PluginStore } from "../src/persistence/PluginStore.ts"
import { MemoryProjection } from "../src/projections/Memory.ts"
import { makeMemoryHandler } from "../src/projections/MemoryHttp.ts"
import * as M from "../src/projections/MemoryModel.ts"
import { D1Binding } from "../src/storage/D1.ts"
import { Catalog } from "../src/workspace/Catalog.ts"
import * as Workspace from "../src/workspace/Live.ts"
import { Notes } from "../src/workspace/Notes.ts"
import { Todos } from "../src/workspace/Todos.ts"
import { WorkspaceStore } from "../src/workspace/WorkspaceStore.ts"

const ownerToken = "memory-projection-owner-token-".repeat(2)
const machineToken = Redacted.make("memory-projection-machine-token-".repeat(2))
const dashboardJwt = "memory-projection-dashboard"
const allowedOrigin = "https://dashboard.example"
const machineId = P.MachineId.make("memory-machine")
const scope = {
  _tag: "Machine" as const,
  workspaceId: "default",
  machineId,
}
const provenance = {
  sourceStore: "machine-plugin",
  sourceKey: "fixture",
  sourceVersion: "1",
  importId: null,
}

const makeRawSnapshot = (
  syncedAt: number,
  overrides: Partial<M.RawMemorySnapshot> = {},
): M.RawMemorySnapshot => ({
  version: 1,
  bank: "owner",
  syncedAt,
  health: {
    ready: true,
    version: "0.4.0",
    queued: 1,
    failedChunks: 0,
    failedRefreshes: 0,
    attention: [],
    llmRetrying: [],
    llmConfigured: true,
    purgeState: "unchecked",
    lastSweepAt: "2026-12-25T10:00:00Z",
    lastBackupAt: "2026-12-25T09:00:00Z",
  },
  counts: {
    live: 3,
    ended: 0,
    retracted: 0,
    superseded: 0,
    forgetting: 0,
    kept: 1,
    turns: 12,
    documents: 4,
  },
  models: [
    {
      id: "model-1",
      name: "Work focus",
      question: "What is the owner working on?",
      entity: null,
      enabled: true,
      answer: "Building Chad memory projection.",
      cites: ["mem-1"],
      lastRefreshedAt: "2026-12-25T10:05:00Z",
      lastError: null,
      lastErrorAt: null,
    },
  ],
  memories: [],
  documents: [],
  ...overrides,
})

const makeMemoryItem = (
  id: string,
  sentence: string,
  overrides: Partial<M.RawMemoryItem> = {},
): M.RawMemoryItem => ({
  id,
  sentence,
  kind: "fact",
  phase: "active",
  status: "live",
  significance: {
    extracted: "normal",
    owner: null,
    effective: "normal",
    value: 0.5,
  },
  observedAt: "2026-12-25T10:00:00Z",
  createdAt: "2026-12-25T10:00:00Z",
  source: "session",
  sourceKind: "turn",
  documentId: null,
  sessionId: "sess-1",
  supersededBy: null,
  endedBy: null,
  strength: 0.85,
  recallable: true,
  ...overrides,
})

const run = <A, E>(
  program: Effect.Effect<
    A,
    E,
    | Machines
    | Authentication
    | CredentialCrypto
    | D1Binding
    | PluginStore
    | Todos
    | Notes
    | Catalog
    | WorkspaceStore
    | MemoryProjection
  >,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sequence = yield* Ref.make(0)
      const database = Layer.succeed(D1Binding, env.DB)
      const persistence = Persistence.layer.pipe(Layer.provide(database))
      const workspace = Workspace.layer.pipe(Layer.provide(database))
      const execution = layerD1.pipe(
        Layer.provide(
          Layer.merge(
            database,
            Layer.succeed(ExecutionRuntime, {
              now: Effect.succeed(1000),
              nextAttemptId: Ref.updateAndGet(sequence, (n) => n + 1).pipe(
                Effect.map((n) => P.AttemptId.make(`memory-attempt-${n}`)),
              ),
            }),
          ),
        ),
      )
      const auth = Authentication.layer({
        ownerToken: Redacted.make(ownerToken),
        accessOwnerSubject: "memory-owner",
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            CredentialCryptoLive,
            MachineCredentialsLive.pipe(Layer.provide(execution)),
            Layer.succeed(AccessTokens, {
              verify: (token) =>
                Redacted.value(token) === dashboardJwt
                  ? Effect.succeed({ subject: "memory-owner" })
                  : Effect.fail(
                      new AuthenticationError({ reason: "unauthenticated" }),
                    ),
            }),
          ),
        ),
      )
      return yield* program.pipe(
        Effect.provide(
          Layer.mergeAll(
            database,
            execution,
            auth,
            CredentialCryptoLive,
            persistence,
            workspace,
            MemoryProjection.layer.pipe(
              Layer.provide(Layer.mergeAll(database, persistence, workspace)),
            ),
          ),
        ),
      )
    }),
  )

const registerMachine = Effect.gen(function* () {
  const machines = yield* Machines
  const crypto = yield* CredentialCrypto
  yield* machines.register({
    machineId,
    name: "Memory fixture",
    capabilities: ["fixture"],
    credentialHash: yield* crypto.hash(machineToken),
  })
})

const seedSnapshot = (
  snapshot: M.RawMemorySnapshot,
  expectedRevision = 0,
  targetScope: {
    readonly _tag: "Machine"
    readonly workspaceId: string
    readonly machineId: string
  } = scope,
) =>
  Effect.gen(function* () {
    const store = yield* PluginStore
    return yield* store.compareAndSet({
      scope: targetScope,
      plugin: M.AsphodelPlugin,
      key: M.SnapshotKey,
      expectedRevision,
      provenance,
      value: { _tag: "Json", content: JSON.stringify(snapshot) },
    })
  })

const readStoredCommands = Effect.gen(function* () {
  const store = yield* PluginStore
  const record = yield* store.get({
    scope,
    plugin: M.AsphodelPlugin,
    key: M.CommandsKey,
  })
  if (
    record === null ||
    record.value === null ||
    record.value._tag !== "Json"
  ) {
    return []
  }
  const text =
    typeof record.value.content === "string"
      ? record.value.content
      : JSON.stringify(record.value.content)
  const envelope = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(M.MemoryCommandEnvelope),
  )(text)
  return envelope.commands
})

it("returns 503 not_configured before snapshot sync and projects enriched memories, known projects, synced notes, and freshness", () =>
  run(
    Effect.gen(function* () {
      const handler = yield* makeMemoryHandler({
        allowedOrigins: [allowedOrigin],
      })
      const ownerHeaders = { authorization: `Bearer ${ownerToken}` }

      const unconfigured = yield* handler(
        new Request("https://chad.example/api/memory", {
          headers: ownerHeaders,
        }),
      )
      expect(unconfigured?.status).toBe(503)
      expect(yield* Effect.promise(() => unconfigured!.json())).toEqual({
        error: { reason: "not_configured" },
      })

      const todos = yield* Todos
      const notes = yield* Notes
      const catalog = yield* Catalog
      const store = yield* PluginStore

      yield* todos.capture({
        id: "task-1",
        title: "Ship memory projection",
        description: "desc",
        project: "chad-cloud",
        priority: 1,
      })
      yield* Effect.promise(() =>
        env.DB.prepare(
          `WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM n WHERE x < 1300)
           INSERT INTO workspace_tasks (id, title, description, project, priority, status, revision, sources, created_at, updated_at)
           SELECT 'bulk-' || printf('%04d', x), 'Other', '', NULL, 1, 'todo', 1, '[]', 1, 1 FROM n`,
        ).run(),
      )
      yield* notes.capture({
        id: "note-alpha",
        title: "Alpha Architecture",
        body: "Live body for alpha.",
        project: "alpha-proj",
      })
      yield* notes.capture({
        id: "note-no-proj",
        title: "Scratch Note",
        body: "Mentions chad-cloud.",
        project: null,
      })
      const cat = yield* catalog.get({})
      yield* catalog.createProject({
        expectedRevision: cat.revision,
        id: "chad",
        name: "ChadCore",
        description: "Core project",
      })
      const cat2 = yield* catalog.get({})
      yield* catalog.createProject({
        expectedRevision: cat2.revision,
        id: "multi-word",
        name: "Not An Identifier",
        description: "Has spaces in name",
      })

      const now = DateTime.toEpochMillis(yield* DateTime.now)
      const freshSnapshot = makeRawSnapshot(now - 10_000, {
        documents: [
          {
            id: "doc-1",
            documentId: "chad-note:note-alpha",
            observedAt: "2026-12-25T10:00:00Z",
            ingestedAt: "2026-12-25T10:01:00Z",
            chunks: 2,
            queued: 0,
            failed: 0,
            memories: 3,
            gone: null,
          },
          {
            id: "doc-2",
            documentId: "chad-note:note-deleted",
            observedAt: "2026-12-25T09:00:00Z",
            ingestedAt: "2026-12-25T09:01:00Z",
            chunks: 1,
            queued: 0,
            failed: 0,
            memories: 1,
            gone: "2026-12-25T09:30:00Z",
          },
          {
            id: "doc-3",
            documentId: "chad-manual/manual-proj/abc",
            observedAt: "2026-12-25T10:00:00Z",
            ingestedAt: "2026-12-25T10:02:00Z",
            chunks: 1,
            queued: 0,
            failed: 0,
            memories: 1,
            gone: null,
          },
        ],
        memories: [
          makeMemoryItem("m-note", "Note derived fact about chad", {
            sourceKind: "document",
            documentId: "chad-note:note-alpha",
          }),
          makeMemoryItem("m-manual", "Manual entry with no name", {
            sourceKind: "document",
            documentId: "chad-manual/manual-proj/abc",
          }),
          makeMemoryItem(
            "m-longest",
            "Deployed CHAD-CLOUD worker yesterday.",
            {},
          ),
          makeMemoryItem(
            "m-boundary-miss",
            "Richard reviewed chad-ui changes.",
            {},
          ),
          makeMemoryItem("m-note-fallback", "Discussed ChadCore in scratch.", {
            sourceKind: "document",
            documentId: "chad-note:note-no-proj",
          }),
        ],
      })
      const snapRecord = yield* seedSnapshot(freshSnapshot)

      yield* store.compareAndSet({
        scope,
        plugin: M.AsphodelPlugin,
        key: M.CommandsKey,
        expectedRevision: 0,
        provenance,
        value: {
          _tag: "Json",
          content: JSON.stringify({
            version: 1,
            commands: [
              {
                _tag: "KeepMemory",
                id: "cmd-settled",
                createdAt: now - 5_000,
                memoryId: "m-note",
              },
              {
                _tag: "UnsyncNote",
                id: "cmd-unsync",
                createdAt: now - 3_000,
                noteId: "note-alpha",
              },
              {
                _tag: "SyncNote",
                id: "cmd-sync-new",
                createdAt: now - 2_000,
                noteId: "note-no-proj",
                title: "Scratch Note",
                body: "Mentions chad-cloud.",
                project: null,
                updatedAt: now - 2_000,
              },
            ],
          }),
        },
      })
      yield* store.compareAndSet({
        scope,
        plugin: M.AsphodelPlugin,
        key: M.ResultsKey,
        expectedRevision: 0,
        provenance,
        value: {
          _tag: "Json",
          content: JSON.stringify({
            version: 1,
            results: [
              {
                id: "cmd-settled",
                status: "applied",
                finishedAt: now - 4_000,
                error: null,
              },
            ],
          }),
        },
      })

      const response = yield* handler(
        new Request("https://chad.example/api/memory", {
          headers: ownerHeaders,
        }),
      )
      expect(response?.status).toBe(200)
      expect(response?.headers.get("cache-control")).toBe("private, no-store")
      expect(response?.headers.get("x-content-type-options")).toBe("nosniff")
      expect(response?.headers.get("referrer-policy")).toBe("no-referrer")

      const projected = yield* Schema.decodeUnknownEffect(M.MemorySnapshot)(
        yield* Effect.promise(() => response!.json()),
      )
      expect(projected.freshness).toBe("fresh")
      expect(projected.knownProjects).toEqual([
        "ChadCore",
        "alpha-proj",
        "chad",
        "chad-cloud",
        "manual-proj",
        "multi-word",
      ])
      expect(
        projected.memories.map((m) => ({
          id: m.id,
          sourceNoteId: m.sourceNoteId,
          sourceNoteTitle: m.sourceNoteTitle,
          project: m.project,
        })),
      ).toEqual([
        {
          id: "m-note",
          sourceNoteId: "note-alpha",
          sourceNoteTitle: "Alpha Architecture",
          project: "alpha-proj",
        },
        {
          id: "m-manual",
          sourceNoteId: null,
          sourceNoteTitle: null,
          project: "manual-proj",
        },
        {
          id: "m-longest",
          sourceNoteId: null,
          sourceNoteTitle: null,
          project: "chad-cloud",
        },
        {
          id: "m-boundary-miss",
          sourceNoteId: null,
          sourceNoteTitle: null,
          project: null,
        },
        {
          id: "m-note-fallback",
          sourceNoteId: "note-no-proj",
          sourceNoteTitle: "Scratch Note",
          project: "ChadCore",
        },
      ])
      expect(projected.syncedNotes).toEqual([
        {
          noteId: "note-alpha",
          documentId: "chad-note:note-alpha",
          chunks: 2,
          queued: 0,
          failed: 0,
          memories: 3,
          syncedAt: "2026-12-25T10:01:00Z",
          pending: "unsync",
        },
        {
          noteId: "note-no-proj",
          documentId: "chad-note:note-no-proj",
          chunks: 0,
          queued: 0,
          failed: 0,
          memories: 0,
          syncedAt: "",
          pending: "sync",
        },
      ])
      expect(projected.pendingCommands).toEqual([
        {
          id: "cmd-unsync",
          kind: "UnsyncNote",
          targetId: "note-alpha",
          createdAt: now - 3_000,
        },
        {
          id: "cmd-sync-new",
          kind: "SyncNote",
          targetId: "note-no-proj",
          createdAt: now - 2_000,
        },
      ])
      expect(projected.recentResults).toHaveLength(1)

      yield* seedSnapshot(makeRawSnapshot(now - 125_000), snapRecord.revision)
      const staleResponse = yield* handler(
        new Request("https://chad.example/api/memory", {
          headers: ownerHeaders,
        }),
      )
      expect(staleResponse?.status).toBe(200)
      const staleProjected = yield* Schema.decodeUnknownEffect(
        M.MemorySnapshot,
      )(yield* Effect.promise(() => staleResponse!.json()))
      expect(staleProjected.freshness).toBe("stale")
    }),
  ))

it("enforces dashboard auth, rejects machine tokens and cross-origin dashboard mutations, and validates inputs strictly", () =>
  run(
    Effect.gen(function* () {
      yield* registerMachine
      const now = DateTime.toEpochMillis(yield* DateTime.now)
      yield* seedSnapshot(makeRawSnapshot(now))
      const handler = yield* makeMemoryHandler({
        allowedOrigins: [allowedOrigin],
      })

      expect(
        (yield* handler(new Request("https://chad.example/api/memory")))
          ?.status,
      ).toBe(401)
      expect(
        (yield* handler(
          new Request("https://chad.example/api/memory", {
            headers: {
              authorization: `Bearer ${Redacted.value(machineToken)}`,
              "x-chad-machine-id": machineId,
            },
          }),
        ))?.status,
      ).toBe(403)
      expect(
        (yield* handler(
          new Request("https://chad.example/api/memory", {
            headers: { "cf-access-jwt-assertion": dashboardJwt },
          }),
        ))?.status,
      ).toBe(200)

      expect(
        (yield* handler(
          new Request("https://chad.example/api/memory/add", {
            method: "POST",
            headers: {
              "cf-access-jwt-assertion": dashboardJwt,
              origin: "https://evil.example",
              "content-type": "application/json",
            },
            body: JSON.stringify({ text: "hello", project: null }),
          }),
        ))?.status,
      ).toBe(403)

      const sameOrigin = yield* handler(
        new Request("https://chad.example/api/memory/add", {
          method: "POST",
          headers: {
            "cf-access-jwt-assertion": dashboardJwt,
            origin: allowedOrigin,
            "content-type": "application/json",
          },
          body: JSON.stringify({ text: "same origin ok", project: null }),
        }),
      )
      expect(sameOrigin?.status).toBe(202)

      expect(
        (yield* handler(
          new Request("https://chad.example/api/memory/add", {
            method: "POST",
            headers: {
              authorization: `Bearer ${ownerToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              text: "excess",
              project: null,
              extra: true,
            }),
          }),
        ))?.status,
      ).toBe(400)

      expect(
        (yield* handler(
          new Request("https://chad.example/api/memory/add", {
            method: "POST",
            headers: {
              authorization: `Bearer ${ownerToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              text: "a".repeat(33 * 1024),
              project: null,
            }),
          }),
        ))?.status,
      ).toBe(413)

      expect(
        (yield* handler(
          new Request("https://chad.example/api/memory", {
            method: "POST",
            headers: { authorization: `Bearer ${ownerToken}` },
          }),
        ))?.status,
      ).toBe(405)

      expect(
        (yield* handler(
          new Request("https://chad.example/api/memory/add", {
            method: "GET",
            headers: { authorization: `Bearer ${ownerToken}` },
          }),
        ))?.status,
      ).toBe(405)

      const assets = {
        fetch: async () =>
          new Response("<html></html>", {
            headers: { "content-type": "text/html" },
          }),
      }
      const page = yield* serveAssets(
        new Request("https://chad.example/memory", {
          headers: { authorization: `Bearer ${ownerToken}` },
        }),
        assets,
      )
      expect(page?.status).toBe(200)
    }),
  ))

it("enqueues add, all memory actions, and note sync/unsync commands with missing/archived note guards", () =>
  run(
    Effect.gen(function* () {
      const now = DateTime.toEpochMillis(yield* DateTime.now)
      yield* seedSnapshot(makeRawSnapshot(now))
      const notes = yield* Notes
      const handler = yield* makeMemoryHandler({
        allowedOrigins: [allowedOrigin],
      })
      const post = (path: string, body: unknown) =>
        handler(
          new Request(`https://chad.example${path}`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${ownerToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
          }),
        )

      const activeNote = yield* notes.capture({
        id: "sync-note-1",
        title: "Active Note",
        body: "Remember this architecture.",
        project: "chad",
      })
      const archivedNote = yield* notes.capture({
        id: "archived-note-1",
        title: "Old Note",
        body: "Archived body.",
        project: null,
      })
      yield* notes.archive({
        id: archivedNote.id,
        expectedRevision: archivedNote.revision,
      })

      const addedWithProject = yield* post("/api/memory/add", {
        text: "Deployed v2 to production",
        project: "chad-cloud",
        referenceDate: "2026-12-20",
      })
      expect(addedWithProject?.status).toBe(202)
      const added1 = yield* Schema.decodeUnknownEffect(M.CommandAccepted)(
        yield* Effect.promise(() => addedWithProject!.json()),
      )

      const addedDefault = yield* post("/api/memory/add", {
        text: "General note",
        project: null,
      })
      expect(addedDefault?.status).toBe(202)
      const added2 = yield* Schema.decodeUnknownEffect(M.CommandAccepted)(
        yield* Effect.promise(() => addedDefault!.json()),
      )

      const actions: ReadonlyArray<M.MemoryActionKind> = [
        "keep",
        "unkeep",
        "retract",
        "end",
        "reopen",
        "forget",
      ]
      for (const action of actions) {
        const res = yield* post("/api/memory/action", {
          memoryId: "mem-42",
          action,
        })
        expect(res?.status).toBe(202)
      }

      expect(
        (yield* post("/api/memory/notes/sync", { noteId: "missing-note" }))
          ?.status,
      ).toBe(404)
      expect(
        (yield* post("/api/memory/notes/sync", { noteId: archivedNote.id }))
          ?.status,
      ).toBe(409)

      const synced = yield* post("/api/memory/notes/sync", {
        noteId: activeNote.id,
      })
      expect(synced?.status).toBe(202)

      const unsynced = yield* post("/api/memory/notes/unsync", {
        noteId: activeNote.id,
      })
      expect(unsynced?.status).toBe(202)

      const commands = yield* readStoredCommands
      expect(commands.map((cmd) => cmd._tag)).toEqual([
        "AddMemory",
        "AddMemory",
        "KeepMemory",
        "UnkeepMemory",
        "RetractMemory",
        "EndMemory",
        "ReopenMemory",
        "ForgetMemory",
        "SyncNote",
        "UnsyncNote",
      ])
      expect(commands[0]).toMatchObject({
        _tag: "AddMemory",
        id: added1.commandId,
        documentId: `chad-manual/chad-cloud/${added1.commandId}`,
        referenceDate: "2026-12-20",
        project: "chad-cloud",
      })
      expect(commands[1]).toMatchObject({
        _tag: "AddMemory",
        id: added2.commandId,
        documentId: `chad-manual/${added2.commandId}`,
        project: null,
      })
      expect(commands[8]).toMatchObject({
        _tag: "SyncNote",
        noteId: activeNote.id,
        title: activeNote.title,
        body: activeNote.body,
        project: activeNote.project,
        updatedAt: activeNote.updatedAt,
      })
      expect(commands[9]).toMatchObject({
        _tag: "UnsyncNote",
        noteId: activeNote.id,
      })
    }),
  ))

it("prunes settled and expired commands, enforces the 50-command cap, and retries CAS conflicts", () =>
  run(
    Effect.gen(function* () {
      const store = yield* PluginStore
      const memory = yield* MemoryProjection
      const now = yield* Clock.currentTimeMillis
      yield* seedSnapshot(makeRawSnapshot(now))

      const expiredCmd: M.MemoryCommand = {
        _tag: "KeepMemory",
        id: "cmd-expired",
        createdAt: now - M.CommandPruneAgeMs - 1_000,
        memoryId: "m-old",
      }
      const settledCmd: M.MemoryCommand = {
        _tag: "KeepMemory",
        id: "cmd-settled",
        createdAt: now - 1_000,
        memoryId: "m-settled",
      }
      const liveCommands: Array<M.MemoryCommand> = Array.from(
        { length: M.MaxPendingCommands - 1 },
        (_, index) => ({
          _tag: "KeepMemory" as const,
          id: `cmd-live-${index}`,
          createdAt: now - 1_000,
          memoryId: `m-${index}`,
        }),
      )

      yield* store.compareAndSet({
        scope,
        plugin: M.AsphodelPlugin,
        key: M.CommandsKey,
        expectedRevision: 0,
        provenance,
        value: {
          _tag: "Json",
          content: JSON.stringify({
            version: 1,
            commands: [expiredCmd, settledCmd, ...liveCommands],
          }),
        },
      })
      yield* store.compareAndSet({
        scope,
        plugin: M.AsphodelPlugin,
        key: M.ResultsKey,
        expectedRevision: 0,
        provenance,
        value: {
          _tag: "Json",
          content: JSON.stringify({
            version: 1,
            results: [
              {
                id: "cmd-settled",
                status: "applied",
                finishedAt: now - 500,
                error: null,
              },
            ],
          }),
        },
      })

      // Adding one more succeeds after pruning expired + settled (49 -> 50)
      const accepted = yield* memory.memoryAction({
        memoryId: "m-50th",
        action: "keep",
      })
      expect(accepted.status).toBe("queued")
      const afterPrune = yield* readStoredCommands
      expect(afterPrune).toHaveLength(M.MaxPendingCommands)
      expect(afterPrune.some((cmd) => cmd.id === "cmd-expired")).toBe(false)
      expect(afterPrune.some((cmd) => cmd.id === "cmd-settled")).toBe(false)

      // 51st pending command hits capacity
      const overflow = yield* Effect.flip(
        memory.memoryAction({ memoryId: "m-51st", action: "keep" }),
      )
      expect(overflow.reason).toBe("capacity")

      // Clear queue and test CAS retry under a simulated conflict on first write
      const head = yield* store.get({
        scope,
        plugin: M.AsphodelPlugin,
        key: M.CommandsKey,
      })
      yield* store.compareAndSet({
        scope,
        plugin: M.AsphodelPlugin,
        key: M.CommandsKey,
        expectedRevision: head!.revision,
        provenance,
        value: {
          _tag: "Json",
          content: JSON.stringify({ version: 1, commands: [] }),
        },
      })

      let conflicts = 0
      const realCompareAndSet = store.compareAndSet
      const contendingStore = PluginStore.of({
        ...store,
        compareAndSet: (input) =>
          Effect.gen(function* () {
            if (input.key === M.CommandsKey && conflicts < 2) {
              conflicts += 1
              yield* realCompareAndSet({
                ...input,
                value: {
                  _tag: "Json",
                  content: JSON.stringify({
                    version: 1,
                    commands: [
                      {
                        _tag: "KeepMemory",
                        id: `racer-${conflicts}`,
                        createdAt: now,
                        memoryId: `racer-mem-${conflicts}`,
                      },
                    ],
                  }),
                },
              })
            }
            return yield* realCompareAndSet(input)
          }),
      })

      const retried = yield* Effect.gen(function* () {
        const projection = yield* MemoryProjection
        return yield* projection.memoryAction({
          memoryId: "m-after-retry",
          action: "forget",
        })
      }).pipe(
        Effect.provide(Layer.fresh(MemoryProjection.layer)),
        Effect.provideService(PluginStore, contendingStore),
      )
      expect(retried.status).toBe("queued")
      expect(conflicts).toBe(2)
      const finalCommands = yield* readStoredCommands
      expect(finalCommands.some((cmd) => cmd.id === retried.commandId)).toBe(
        true,
      )
    }),
  ))
