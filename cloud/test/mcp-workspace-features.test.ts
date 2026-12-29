import { env } from "cloudflare:workers"
import { SELF } from "cloudflare:test"
import { DateTime, Effect, Layer, Redacted, Schema } from "effect"
import { Tool } from "effect/ai"
import { expect, it } from "vitest"
import {
  AccessTokens,
  Authentication,
  AuthenticationError,
  CredentialCrypto,
  MachineCredentials,
} from "../src/auth/Authentication.ts"
import { CredentialCryptoLive } from "../src/auth/Crypto.ts"
import { ClientId } from "../src/auth/ClientCredentials.ts"
import { PullRequests } from "../src/github/GitHub.ts"
import * as GitHubModel from "../src/github/Model.ts"
import { GitHubReadCache } from "../src/github/ReadCache.ts"
import { GitHubCacheStore } from "../src/github/ReadCacheStore.ts"
import { GitHubTransport } from "../src/github/Transport.ts"
import { layerD1 } from "../src/execution/D1.ts"
import { executionRuntimeLive } from "../src/execution/Runtime.ts"
import { layer as activityLayer } from "../src/projections/Activity.ts"
import { HostProjection } from "../src/projections/Host.ts"
import { MemoryProjection } from "../src/projections/Memory.ts"
import * as MemoryModel from "../src/projections/MemoryModel.ts"
import { SentryProjection } from "../src/projections/Sentry.ts"
import * as Persistence from "../src/persistence/Live.ts"
import type { Scope } from "../src/persistence/Model.ts"
import { PluginStore } from "../src/persistence/PluginStore.ts"
import { D1Binding } from "../src/storage/D1.ts"
import * as Workspace from "../src/workspace/Live.ts"
import { Notes } from "../src/workspace/Notes.ts"
import { MachineId } from "../src/execution/Protocol.ts"
import * as Mcp from "../src/http/Mcp.ts"
import {
  McpToolPolicy,
  canDiscoverTool,
  type McpCaller,
} from "../src/http/McpAccess.ts"
import worker from "../src/worker.ts"

const ownerToken = "mcp-workspace-feature-owner-".repeat(2)
const origin = "https://dashboard.example.com"
const bindings = {
  DB: env.DB,
  OWNER_API_TOKEN: ownerToken,
  DASHBOARD_ORIGIN: origin,
  CLUSTER_POOL: SELF,
  CLUSTER_GATEWAY_TOKEN: "entities-proof",
}

const ToolResult = Schema.Struct({
  isError: Schema.optionalKey(Schema.Boolean),
  structuredContent: Schema.optionalKey(Schema.Unknown),
  content: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        type: Schema.String,
        text: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
})
const RpcEnvelope = Schema.Struct({
  result: Schema.optionalKey(ToolResult),
  error: Schema.optionalKey(
    Schema.Struct({ code: Schema.Number, message: Schema.String }),
  ),
})
const ListEnvelope = Schema.Struct({
  result: Schema.Struct({
    tools: Schema.Array(Schema.Struct({ name: Schema.String })),
  }),
})

const rpcRequest = (
  method: string,
  params: Record<string, unknown>,
  headers: Record<string, string>,
) =>
  new Request("https://cloud.example.com/mcp", {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  })

const decodeJson = <A>(schema: Schema.ConstraintDecoder<A>, value: unknown) =>
  Schema.decodeUnknownEffect(schema)(value)

const resultText = (envelope: typeof RpcEnvelope.Type): string => {
  const result = envelope.result
  if (result === undefined) return JSON.stringify(envelope.error ?? {})
  const texts = (result.content ?? []).flatMap((part) =>
    part.text === undefined ? [] : [part.text],
  )
  if (result.structuredContent !== undefined) {
    texts.push(JSON.stringify(result.structuredContent))
  }
  return texts.join("\n")
}

const resultValue = (envelope: typeof RpcEnvelope.Type): unknown => {
  const result = envelope.result
  if (result === undefined) return undefined
  if (result.structuredContent !== undefined) return result.structuredContent
  const text = resultText(envelope)
  return text === "" ? undefined : JSON.parse(text)
}

const directRpc = (request: Request) =>
  Effect.gen(function* () {
    const response = yield* Mcp.handle(request, { allowedOrigins: [] })
    expect(response.status).toBe(200)
    const body: unknown = yield* Effect.promise(() => response.json())
    return yield* decodeJson(RpcEnvelope, body)
  })

const directTool = (name: string, args: unknown) =>
  directRpc(
    rpcRequest(
      "tools/call",
      { name, arguments: args },
      { authorization: `Bearer ${ownerToken}` },
    ),
  )

const directList = () =>
  Effect.gen(function* () {
    const response = yield* Mcp.handle(
      rpcRequest("tools/list", {}, { authorization: `Bearer ${ownerToken}` }),
      { allowedOrigins: [] },
    )
    expect(response.status).toBe(200)
    const body: unknown = yield* Effect.promise(() => response.json())
    return yield* decodeJson(ListEnvelope, body)
  })

const makeRawSnapshot = (syncedAt: number): MemoryModel.RawMemorySnapshot => ({
  version: 1,
  bank: "owner",
  syncedAt,
  health: {
    ready: true,
    version: "0.4.0",
    queued: 0,
    failedChunks: 0,
    failedRefreshes: 0,
    attention: [],
    llmRetrying: [],
    llmConfigured: true,
    purgeState: "unchecked",
    lastSweepAt: null,
    lastBackupAt: null,
  },
  counts: {
    live: 1,
    ended: 0,
    retracted: 0,
    superseded: 0,
    forgetting: 0,
    kept: 0,
    turns: 1,
    documents: 0,
  },
  models: [],
  memories: [
    {
      id: "mem-1",
      sentence: "MCP keeps memory async.",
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
      sessionId: "session-1",
      supersededBy: null,
      endedBy: null,
      strength: null,
      recallable: true,
    },
  ],
  documents: [],
})

it("serves memory, projection summaries and pull requests over MCP with strict inputs and async memory semantics", async () => {
  const seen: Array<{ path: string; body: unknown }> = []
  const viewer = {
    data: {
      viewer: {
        login: "owner",
        organizations: {
          nodes: [{ login: "team" }],
          pageInfo: { hasNextPage: false },
        },
      },
    },
  }
  const pr = {
    repository: { nameWithOwner: "team/app" },
    number: 12,
    title: "A real-shaped change",
    isDraft: false,
    updatedAt: "2026-12-21T12:00:00Z",
    author: { login: "owner" },
    reviewDecision: null,
    additions: 4,
    deletions: 2,
    changedFiles: 1,
    headRefOid: "a".repeat(40),
    baseRefOid: "b".repeat(40),
    commits: {
      nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }],
    },
  }
  const search = {
    data: {
      search: {
        issueCount: 1,
        nodes: [pr],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    },
  }
  const detail = { data: { repository: { pullRequest: pr } } }
  const files = [
    {
      filename: "src/new.ts",
      status: "modified",
      additions: 1,
      deletions: 1,
      patch: "@@ -1 +1 @@\n-old\n+new",
    },
  ]
  const responses: Array<unknown> = [viewer, search, detail, files, detail]

  await Effect.runPromise(
    Effect.gen(function* () {
      const database = Layer.succeed(D1Binding, env.DB)
      const persistence = Persistence.layer.pipe(Layer.provide(database))
      const workspace = Workspace.layer.pipe(Layer.provide(database))
      const github = PullRequests.layer.pipe(
        Layer.provide(
          GitHubReadCache.layer.pipe(Layer.provide(GitHubCacheStore.memory)),
        ),
        Layer.provide(
          Layer.succeed(GitHubTransport, {
            partition: "mcp-workspace-feature",
            request: (path, body) =>
              Effect.sync(() => {
                seen.push({ path, body })
                const next = responses.shift()
                if (next === undefined)
                  throw new Error("Unexpected GitHub read")
                return next
              }),
          }),
        ),
      )
      const auth = Authentication.layer({
        ownerToken: Redacted.make(ownerToken),
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            CredentialCryptoLive,
            Layer.succeed(MachineCredentials, {
              find: () => Effect.succeed(undefined),
            }),
            Layer.succeed(AccessTokens, {
              verify: () =>
                Effect.fail(
                  new AuthenticationError({ reason: "unauthenticated" }),
                ),
            }),
          ),
        ),
      )
      const layers = Layer.mergeAll(
        database,
        persistence,
        workspace,
        auth,
        MemoryProjection.layer.pipe(
          Layer.provide(Layer.mergeAll(database, persistence, workspace)),
        ),
        activityLayer.pipe(Layer.provide(database)),
        HostProjection.layer.pipe(
          Layer.provide(Layer.merge(database, persistence)),
        ),
        SentryProjection.layer.pipe(
          Layer.provide(Layer.merge(database, persistence)),
        ),
        layerD1.pipe(
          Layer.provide(Layer.merge(database, executionRuntimeLive)),
        ),
        github,
      )

      yield* Effect.gen(function* () {
        const store = yield* PluginStore
        const notes = yield* Notes
        const now = DateTime.toEpochMillis(yield* DateTime.now)
        const scope = {
          _tag: "Machine",
          workspaceId: "default",
          machineId: MachineId.make("mcp-feature-machine"),
        } satisfies Scope
        const provenance = {
          sourceStore: "machine-plugin",
          sourceKey: "fixture",
          sourceVersion: "1",
          importId: null,
        }

        const unconfigured = yield* directTool("memorySnapshot", {})
        expect(unconfigured.result?.isError).toBe(true)
        expect(resultText(unconfigured)).toContain("not_configured")
        const host = yield* directTool("hostStatus", {})
        expect(host.result?.isError).toBe(true)
        expect(resultText(host)).toContain("not_configured")
        const sentry = yield* directTool("sentryAlertsList", { limit: 10 })
        expect(sentry.result?.isError).toBe(true)
        expect(resultText(sentry)).toContain("not_configured")
        const activity = yield* directTool("activityRecent", { limit: 10 })
        expect(activity.result?.isError).not.toBe(true)
        const activityValue = yield* decodeJson(
          Schema.Struct({
            turns: Schema.Array(Schema.Unknown),
            next: Schema.NullOr(Schema.Unknown),
          }),
          resultValue(activity),
        )
        expect(activityValue.turns).toEqual([])

        yield* store.compareAndSet({
          scope,
          plugin: MemoryModel.AsphodelPlugin,
          key: MemoryModel.SnapshotKey,
          expectedRevision: 0,
          provenance,
          value: {
            _tag: "Json",
            content: JSON.stringify(makeRawSnapshot(now)),
          },
        })

        const snapshot = yield* directTool("memorySnapshot", {})
        expect(snapshot.result?.isError).not.toBe(true)
        const snapshotValue = yield* decodeJson(
          MemoryModel.MemorySnapshot,
          resultValue(snapshot),
        )
        expect(snapshotValue.freshness).toBe("fresh")
        expect(snapshotValue.memories[0]?.id).toBe("mem-1")

        const added = yield* directTool("memoryAdd", {
          text: "hello world",
          project: null,
        })
        expect(added.result?.isError).not.toBe(true)
        const accepted = yield* decodeJson(
          MemoryModel.CommandAccepted,
          resultValue(added),
        )
        expect(accepted.status).toBe("queued")

        const action = yield* directTool("memoryAction", {
          memoryId: "mem-1",
          action: "keep",
        })
        expect(action.result?.isError).not.toBe(true)

        yield* notes.capture({
          id: "mcp-note",
          title: "MCP note",
          body: "Sync me.",
          project: null,
        })
        const sync = yield* directTool("memoryNoteSync", { noteId: "mcp-note" })
        expect(sync.result?.isError).not.toBe(true)
        const unsync = yield* directTool("memoryNoteUnsync", {
          noteId: "mcp-note",
        })
        expect(unsync.result?.isError).not.toBe(true)
        const missing = yield* directTool("memoryNoteSync", {
          noteId: "missing-note",
        })
        expect(missing.result?.isError).toBe(true)
        expect(resultText(missing)).toContain("not_found")

        const pending = yield* directTool("memorySnapshot", {})
        const pendingValue = yield* decodeJson(
          MemoryModel.MemorySnapshot,
          resultValue(pending),
        )
        expect(
          pendingValue.pendingCommands.map((command) => command.kind),
        ).toEqual(["AddMemory", "KeepMemory", "SyncNote", "UnsyncNote"])

        const invalid = yield* directTool("memoryAdd", {
          text: "hello",
          project: null,
          extra: true,
        })
        expect(invalid.result?.isError).toBe(true)
        expect(JSON.stringify(invalid)).not.toContain('"isError":false')

        const listInput = {
          scope: "all",
          after: null,
          repository: null,
          search: "",
        }
        const list = yield* directTool("pullRequestsList", listInput)
        expect(list.result?.isError).not.toBe(true)
        const listValue = yield* decodeJson(
          GitHubModel.PullRequestPage,
          resultValue(list),
        )
        expect(listValue.account).toBe("owner")
        expect(
          listValue.requests.map((request) => ({
            repository: request.repository,
            number: request.number,
          })),
        ).toEqual([{ repository: "team/app", number: 12 }])
        const callsAfterFirstList = seen.length
        const cached = yield* directTool("pullRequestsList", listInput)
        expect(cached.result?.isError).not.toBe(true)
        expect(seen.length).toBe(callsAfterFirstList)

        const detailResult = yield* directTool("pullRequestsDetail", {
          repository: "team/app",
          number: 12,
          page: 1,
          head: null,
          base: null,
        })
        expect(detailResult.result?.isError).not.toBe(true)
        const detailValue = yield* decodeJson(
          GitHubModel.PullRequestDetail,
          resultValue(detailResult),
        )
        expect(detailValue.request).toEqual({
          repository: "team/app",
          number: 12,
          title: "A real-shaped change",
          author: "owner",
          draft: false,
          updatedAt: "2026-12-21T12:00:00Z",
          url: "https://github.com/team/app/pull/12",
          review: null,
          checks: "SUCCESS",
          additions: 4,
          deletions: 2,
          changedFiles: 1,
          head: "a".repeat(40),
          base: "b".repeat(40),
        })
        expect(detailValue.files[0]?.path).toBe("src/new.ts")

        const discovery = yield* directList()
        const names = discovery.result.tools.map((tool) => tool.name)
        expect(names).toContain("memorySnapshot")
        expect(names).toContain("pullRequestsList")
        expect(names).not.toContain("session_create")
        expect(names).not.toContain("admin_status")
      }).pipe(Effect.provide(layers))
    }),
  )
})

const insertClient = async (
  clientId: string,
  token: string,
  grants: ReadonlyArray<Record<string, unknown>>,
) => {
  const hash = await Effect.runPromise(
    Effect.gen(function* () {
      const crypto = yield* CredentialCrypto
      return yield* crypto.hash(Redacted.make(token))
    }).pipe(Effect.provide(CredentialCryptoLive)),
  )
  const now = Date.now()
  await env.DB.prepare(
    `INSERT INTO client_credentials
      (client_id, name, credential_hash, grants, revoked, revoked_at, expires_at, revision, created_at, updated_at)
     VALUES (?, ?, ?, ?, 0, NULL, ?, 1, ?, ?)`,
  )
    .bind(
      clientId,
      "MCP test client",
      hash,
      JSON.stringify(grants),
      now + 3_600_000,
      now,
      now,
    )
    .run()
}

const clientRpc = (
  clientId: string,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
) =>
  worker.fetch(
    rpcRequest(method, params, {
      authorization: `Bearer ${token}`,
      "x-chad-client-id": clientId,
    }),
    bindings,
  )

const decodeWorkerRpc = async (response: Response) => {
  expect(response.status).toBe(200)
  const body: unknown = await response.json()
  return Effect.runPromise(decodeJson(RpcEnvelope, body))
}

const decodeWorkerList = async (response: Response) => {
  expect(response.status).toBe(200)
  const body: unknown = await response.json()
  return Effect.runPromise(decodeJson(ListEnvelope, body))
}

it("uses explicit tool policy annotations across groups and fails closed for unclassified tools", () => {
  const clientId = ClientId.make("synthetic-client")
  const machineId = MachineId.make("synthetic-machine")
  const owner: McpCaller = { _tag: "Owner" }
  const machine: McpCaller = { _tag: "Machine", machineId }
  const workspaceClient: McpCaller = {
    _tag: "Client",
    clientId,
    grants: [{ _tag: "Workspace" }],
  }
  const executorClient: McpCaller = {
    _tag: "Client",
    clientId,
    grants: [{ _tag: "Executor", machineIds: [machineId] }],
  }
  const adminClient: McpCaller = {
    _tag: "Client",
    clientId,
    grants: [{ _tag: "Admin", machineIds: [machineId] }],
  }
  const adminTool = Tool.make("future_admin_tool", {
    success: Schema.String,
  }).annotate(McpToolPolicy, { group: "admin", humanOnly: true })
  const executorTool = Tool.make("future_executor_tool", {
    success: Schema.String,
  }).annotate(McpToolPolicy, { group: "executor", humanOnly: true })
  const machineWorkspaceTool = Tool.make("future_machine_workspace_tool", {
    success: Schema.String,
  }).annotate(McpToolPolicy, { group: "workspace", humanOnly: false })
  const humanWorkspaceTool = Tool.make("future_human_workspace_tool", {
    success: Schema.String,
  }).annotate(McpToolPolicy, { group: "workspace", humanOnly: true })
  const unclassifiedTool = Tool.make("future_unclassified_tool", {
    success: Schema.String,
  })

  expect(canDiscoverTool(owner, adminTool)).toBe(true)
  expect(canDiscoverTool(owner, executorTool)).toBe(true)
  expect(canDiscoverTool(owner, machineWorkspaceTool)).toBe(true)
  expect(canDiscoverTool(owner, humanWorkspaceTool)).toBe(true)
  expect(canDiscoverTool(owner, unclassifiedTool)).toBe(false)

  expect(canDiscoverTool(adminClient, adminTool)).toBe(true)
  expect(canDiscoverTool(adminClient, executorTool)).toBe(false)
  expect(canDiscoverTool(adminClient, humanWorkspaceTool)).toBe(false)
  expect(canDiscoverTool(executorClient, executorTool)).toBe(true)
  expect(canDiscoverTool(executorClient, adminTool)).toBe(false)
  expect(canDiscoverTool(workspaceClient, humanWorkspaceTool)).toBe(true)
  expect(canDiscoverTool(workspaceClient, executorTool)).toBe(false)
  expect(canDiscoverTool(workspaceClient, unclassifiedTool)).toBe(false)

  expect(canDiscoverTool(machine, machineWorkspaceTool)).toBe(true)
  expect(canDiscoverTool(machine, humanWorkspaceTool)).toBe(false)
  expect(canDiscoverTool(machine, executorTool)).toBe(false)
  expect(canDiscoverTool(machine, adminTool)).toBe(false)
  expect(canDiscoverTool(machine, unclassifiedTool)).toBe(false)
})

it("filters workspace client discovery and calls by annotations and rejects ambiguous credentials", async () => {
  const workspaceClient = "mcp-workspace-client"
  const workspaceToken = "workspace-client-token-".repeat(2)

  await insertClient(workspaceClient, workspaceToken, [{ _tag: "Workspace" }])

  const workspaceList = await decodeWorkerList(
    await clientRpc(workspaceClient, workspaceToken, "tools/list"),
  )
  const workspaceNames = workspaceList.result.tools.map((tool) => tool.name)
  expect(workspaceNames).toContain("todosList")
  expect(workspaceNames).toContain("memorySnapshot")
  expect(workspaceNames).toContain("pullRequestsList")
  expect(workspaceNames).not.toContain("session_create")
  expect(workspaceNames).not.toContain("machine_status")

  await insertClient("mcp-connector", workspaceToken, [
    {
      _tag: "Connector",
      workspaceId: "workspace",
      connectorId: MachineId.make("connector"),
      connectionIds: ["discord"],
    },
  ])
  const connectorList = await decodeWorkerList(
    await clientRpc("mcp-connector", workspaceToken, "tools/list"),
  )
  expect(connectorList.result.tools).toEqual([])

  const memory = await decodeWorkerRpc(
    await clientRpc(workspaceClient, workspaceToken, "tools/call", {
      name: "memorySnapshot",
      arguments: {},
    }),
  )
  expect(memory.result?.isError).toBe(true)
  expect(resultText(memory)).toContain("not_configured")
  expect(JSON.stringify(memory)).not.toContain(workspaceToken)
  const pullRequests = await decodeWorkerRpc(
    await clientRpc(workspaceClient, workspaceToken, "tools/call", {
      name: "pullRequestsList",
      arguments: { scope: "all", after: null, repository: null, search: "" },
    }),
  )
  expect(pullRequests.result?.isError).toBe(true)
  expect(resultText(pullRequests)).toContain("not_configured")
  expect(JSON.stringify(pullRequests)).not.toContain(workspaceToken)
  const hidden = await decodeWorkerRpc(
    await clientRpc(workspaceClient, workspaceToken, "tools/call", {
      name: "session_create",
      arguments: {
        sessionId: "hidden-session",
        threadId: "hidden-thread",
        machineId: "hidden-machine",
      },
    }),
  )
  expect(hidden.result).toBeUndefined()

  const ambiguous = await worker.fetch(
    rpcRequest(
      "tools/list",
      {},
      {
        authorization: `Bearer ${workspaceToken}`,
        "x-chad-client-id": workspaceClient,
        "x-chad-machine-id": "hidden-machine",
      },
    ),
    bindings,
  )
  expect(ambiguous.status).toBe(401)
  const missingBearer = await worker.fetch(
    rpcRequest("tools/list", {}, { "x-chad-client-id": workspaceClient }),
    bindings,
  )
  expect(missingBearer.status).toBe(401)
})
