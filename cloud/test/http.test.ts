import { env } from "cloudflare:workers"
import { SELF } from "cloudflare:test"
import { Effect, Layer, Redacted, Schema } from "effect"
import { expect, it } from "vitest"
import {
  AccessTokens,
  Authentication,
  AuthenticationError,
} from "../src/auth/Authentication.ts"
import { CredentialCryptoLive } from "../src/auth/Crypto.ts"
import { MachineCredentialsLive } from "../src/auth/Machines.ts"
import { layerD1 } from "../src/execution/D1.ts"
import * as P from "../src/execution/Protocol.ts"
import { executionRuntimeLive } from "../src/execution/Runtime.ts"
import { makeHandler } from "../src/http/Routes.ts"
import * as Persistence from "../src/persistence/Live.ts"
import { D1Binding } from "../src/storage/D1.ts"
import * as Workspace from "../src/workspace/Live.ts"
import * as C from "../src/workspace/CatalogModel.ts"
import * as N from "../src/workspace/Note.ts"
import * as T from "../src/workspace/TodoModel.ts"
import * as M from "../src/workspace/MetadataModel.ts"
import worker from "../src/worker.ts"

const ownerToken = "owner-http-fixture-".repeat(4)
const origin = "https://dashboard.example.com"
const bindings = {
  DB: env.DB,
  OWNER_API_TOKEN: ownerToken,
  DASHBOARD_ORIGIN: origin,
  CLUSTER_POOL: SELF,
  CLUSTER_GATEWAY_TOKEN: "entities-proof",
}
const send = (
  path: string,
  body: unknown,
  token = ownerToken,
  machineId?: string,
  execution?: P.ExecutionRef,
) =>
  worker.fetch(
    new Request(`https://cloud.example.com${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        ...(machineId === undefined ? {} : { "x-chad-machine-id": machineId }),
        ...(execution === undefined
          ? {}
          : { "x-chad-execution": JSON.stringify(execution) }),
      },
      body: JSON.stringify(body),
    }),
    bindings,
  )
const decoded = async <A>(
  response: Response,
  schema: Schema.ConstraintDecoder<A>,
) => {
  expect(response.status).toBe(200)
  const input: unknown = await response.json()
  return Effect.runPromise(Schema.decodeUnknownEffect(schema)(input))
}
const registration = Schema.Struct({ machine: P.Machine, token: Schema.String })
const rpc = (
  method: string,
  params: Record<string, unknown> = {},
  machine?: {
    readonly token: string
    readonly machineId: string
    readonly execution: P.ExecutionRef
  },
) =>
  worker.fetch(
    new Request("https://cloud.example.com/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${machine?.token ?? ownerToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": method,
        ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
        ...(machine === undefined
          ? {}
          : {
              "x-chad-machine-id": machine.machineId,
              "x-chad-execution": JSON.stringify(machine.execution),
            }),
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
    }),
    bindings,
  )

it("serves authenticated workspace and fenced execution without exposing or accepting credential verifiers", async () => {
  const unauthenticated = await worker.fetch(
    new Request("https://cloud.example.com/api/todos"),
    bindings,
  )
  expect(unauthenticated.status).toBe(401)
  for (const path of ["/api/host", "/api/sentry"]) {
    expect(
      (
        await worker.fetch(
          new Request(`https://cloud.example.com${path}`),
          bindings,
        )
      ).status,
    ).toBe(401)
    const response = await worker.fetch(
      new Request(`https://cloud.example.com${path}`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      bindings,
    )
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({
      error: { reason: "not_configured" },
    })
  }
  expect(
    (await worker.fetch(new Request("https://cloud.example.com/mcp"), bindings))
      .status,
  ).toBe(401)
  const rejected = await send("/api/machines/register", {
    machineId: "desktop",
    name: "Desktop",
    capabilities: [],
    credentialHash: "attacker-selected",
  })
  expect(rejected.status).toBe(400)
  const machine = await decoded(
    await send("/api/machines/register", {
      machineId: "desktop",
      name: "Desktop",
      capabilities: [],
    }),
    registration,
  )
  expect(machine.token.length).toBeGreaterThanOrEqual(32)
  expect(
    (
      await send("/api/machines/register", {
        machineId: "desktop",
        name: "Desktop",
        capabilities: [],
      })
    ).status,
  ).toBe(409)
  const listing = await send("/api/machines/list", { after: null, limit: 10 })
  const listingText = await listing.text()
  expect(listing.status).toBe(200)
  expect(listingText).not.toContain(machine.token)
  expect(listingText).not.toContain("credentialHash")
  const stored = await env.DB.prepare(
    "SELECT credential_hash FROM execution_machines WHERE machine_id = ?",
  )
    .bind("desktop")
    .first()
  expect(stored?.credential_hash).not.toBe(machine.token)
  expect(typeof stored?.credential_hash).toBe("string")

  const task = {
    id: "captured",
    title: "Captured only",
    description: "",
    project: null,
    priority: 1,
  }
  expect(
    (await send("/api/todos", task, machine.token, "desktop")).status,
  ).toBe(403)
  const captured = await decoded(await send("/api/todos", task), T.Todo)
  expect(captured.status).toBe("todo")
  expect(
    (await send("/api/todos/edit", { ...task, expectedRevision: 0 })).status,
  ).toBe(400)
  expect(
    (await send("/api/todos/edit", { ...task, expectedRevision: 2 })).status,
  ).toBe(409)
  const read = await worker.fetch(
    new Request("https://cloud.example.com/api/todos?limit=10", {
      headers: { authorization: `Bearer ${ownerToken}` },
    }),
    bindings,
  )
  expect((await decoded(read, T.Page)).tasks).toHaveLength(1)
  const note = await decoded(
    await send("/api/notes/capture", {
      id: "note-1",
      title: "Reference",
      body: "Retained reference material",
      project: null,
    }),
    N.Note,
  )
  const get = (path: string) =>
    worker.fetch(
      new Request(`https://cloud.example.com${path}`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      bindings,
    )
  expect(await decoded(await get("/api/notes/get?id=note-1"), N.Note)).toEqual(
    note,
  )
  const catalog = await decoded(await get("/api/catalog"), C.Snapshot)
  const organized = await decoded(
    await send("/api/catalog/project-create", {
      id: "project-1",
      name: "Project",
      description: "",
      expectedRevision: catalog.revision,
    }),
    C.Snapshot,
  )
  expect(organized.projects.map((project) => project.id)).toEqual(["project-1"])
  const identity = { machineId: "desktop", incarnationId: "process-1" }
  await decoded(
    await send(
      "/api/machines/connect",
      { ...identity, protocolVersion: 1 },
      machine.token,
      "desktop",
    ),
    P.ConnectResult,
  )
  const ready = await decoded(
    await send(
      "/api/machines/capabilities",
      {
        ...identity,
        capabilities: ["fixture-plugin"],
      },
      machine.token,
      "desktop",
    ),
    P.Machine,
  )
  expect(ready.readyCapabilities).toEqual(["fixture-plugin"])
  expect(
    (
      await send(
        "/api/sessions/create",
        { sessionId: "session-1", threadId: "thread-1", machineId: "desktop" },
        machine.token,
        "desktop",
      )
    ).status,
  ).toBe(401)
  await decoded(
    await send("/api/sessions/create", {
      sessionId: "session-1",
      threadId: "thread-1",
      machineId: "desktop",
    }),
    P.Session,
  )
  await decoded(
    await send("/api/sessions/admit", {
      sessionId: "session-1",
      requestKey: "request-1",
      turnId: "turn-1",
      payload: { _tag: "Message", text: "Approved work", source: "owner" },
    }),
    P.WorkRequest,
  )
  const claimed = await decoded(
    await send(
      "/api/execution/claim",
      {
        requestKey: "request-1",
        incarnationId: "process-1",
        operationId: "claim-1",
      },
      machine.token,
      "desktop",
    ),
    P.ClaimResult,
  )
  if (claimed._tag !== "Granted")
    throw new Error("Expected a granted execution")
  const unresolved = await decoded(
    await send(
      "/api/execution/attempts",
      {
        incarnationId: "process-1",
        after: null,
        limit: 100,
      },
      machine.token,
      "desktop",
    ),
    P.ListAttemptsResult,
  )
  expect(unresolved.attempts.map((attempt) => attempt.execution)).toEqual([
    claimed.execution,
  ])
  const otherMachine = await decoded(
    await send("/api/machines/register", {
      machineId: "other",
      name: "Other",
      capabilities: [],
    }),
    registration,
  )
  expect(
    (
      await send(
        "/api/todos/capture",
        { ...task, id: "wrong-machine" },
        otherMachine.token,
        "other",
        claimed.execution,
      )
    ).status,
  ).toBe(403)
  expect(
    (
      await send(
        "/api/todos/capture",
        { ...task, id: "missing-attempt" },
        machine.token,
        "desktop",
        {
          ...claimed.execution,
          attemptId: P.AttemptId.make("not-a-granted-attempt"),
        },
      )
    ).status,
  ).toBe(403)
  const machineCaptured = await decoded(
    await send(
      "/api/todos/capture",
      {
        ...task,
        id: "model-captured",
      },
      machine.token,
      "desktop",
      claimed.execution,
    ),
    T.Todo,
  )
  expect(machineCaptured.status).toBe("todo")
  const machineContext = {
    token: machine.token,
    machineId: "desktop",
    execution: claimed.execution,
  }
  const machineDiscovery = await decoded(
    await rpc("tools/list", {}, machineContext),
    Schema.Struct({
      result: Schema.Struct({
        tools: Schema.Array(Schema.Struct({ name: Schema.String })),
      }),
    }),
  )
  const machineToolNames = machineDiscovery.result.tools.map(
    (tool) => tool.name,
  )
  expect(machineToolNames).toContain("todosCapture")
  expect(machineToolNames).toContain("catalog_get")
  expect(machineToolNames).toHaveLength(34)
  expect(machineToolNames).not.toContain("memorySnapshot")
  expect(machineToolNames).not.toContain("pullRequestsList")
  expect(machineToolNames).not.toContain("session_create")
  expect(machineToolNames).not.toContain("admin_status")
  const workAfterCapture = await env.DB.prepare(
    "SELECT count(*) AS total FROM execution_requests",
  ).first()
  expect(workAfterCapture?.total).toBe(1)
  const active = await decoded(
    await send("/api/sessions/active", { sessionId: "session-1" }),
    P.Attempt,
  )
  expect(active.execution).toEqual(claimed.execution)
  expect(
    (
      await send(
        "/api/sessions/resolve-stopped",
        {
          execution: claimed.execution,
          operationId: "machine-cannot-resolve",
          reason: "untrusted confirmation",
        },
        machine.token,
        "desktop",
        claimed.execution,
      )
    ).status,
  ).toBe(401)
  expect(
    (
      await send(
        "/api/execution/reconcile",
        {
          execution: claimed.execution,
          incarnationId: "process-2",
          operationId: "forged-confirmation",
          authorization: {
            _tag: "OwnerConfirmedStopped",
            evidence: "untrusted claim",
          },
          note: "",
        },
        machine.token,
        "desktop",
      )
    ).status,
  ).toBe(403)
  expect(
    (
      await send(
        "/api/execution/checkpoint",
        {
          execution: claimed.execution,
          operationId: "oversized-checkpoint",
          firstSequence: 0,
          events: Array.from({ length: 3 }, () => ({
            _tag: "History",
            message: "x".repeat(400_000),
          })),
        },
        machine.token,
        "desktop",
      )
    ).status,
  ).toBe(413)
  const history = "finished ".repeat(10_000)
  const completed = await decoded(
    await send(
      "/api/execution/complete",
      {
        execution: claimed.execution,
        operationId: "complete-1",
        outcome: { _tag: "Succeeded", result: { done: true } },
        checkpoint: {
          firstSequence: 0,
          events: [{ _tag: "History", message: history }],
        },
      },
      machine.token,
      "desktop",
    ),
    P.CompleteResult,
  )
  expect(completed.committedThrough).toBe(0)
  expect(completed.outcome._tag).toBe("Succeeded")
  const resolved = await decoded(
    await send(
      "/api/execution/attempts",
      {
        incarnationId: "process-1",
        after: null,
        limit: 100,
      },
      machine.token,
      "desktop",
    ),
    P.ListAttemptsResult,
  )
  expect(resolved.attempts).toEqual([])
  expect(
    (
      await send(
        "/api/todos/capture",
        { ...task, id: "finished-attempt" },
        machine.token,
        "desktop",
        claimed.execution,
      )
    ).status,
  ).toBe(403)
  expect((await rpc("tools/list", {}, machineContext)).status).toBe(403)
  const snapshot = await decoded(
    await send(
      "/api/execution/snapshot",
      {
        execution: claimed.execution,
        after: null,
        limit: 100,
        expectedRevision: null,
      },
      machine.token,
      "desktop",
    ),
    P.Snapshot,
  )
  expect(snapshot.committedThrough).toBe(0)
  expect(snapshot.history).toEqual([history])
  expect(
    (await send("/api/machines/revoke", { machineId: "desktop" })).status,
  ).toBe(200)
  expect(
    (await send("/api/machines/heartbeat", identity, machine.token, "desktop"))
      .status,
  ).toBe(401)
})

it("requires a permitted origin for dashboard REST and MCP mutations", async () => {
  const database = Layer.succeed(D1Binding, env.DB)
  const execution = layerD1.pipe(
    Layer.provide(Layer.merge(database, executionRuntimeLive)),
  )
  const auth = Authentication.layer({
    ownerToken: Redacted.make(ownerToken),
    accessOwnerSubject: "owner",
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        CredentialCryptoLive,
        MachineCredentialsLive.pipe(Layer.provide(execution)),
        Layer.succeed(AccessTokens, {
          verify: (token) =>
            Redacted.value(token) === "dashboard-fixture"
              ? Effect.succeed({ subject: "owner" })
              : Effect.fail(
                  new AuthenticationError({ reason: "unauthenticated" }),
                ),
        }),
      ),
    ),
  )
  await Effect.runPromise(
    Effect.gen(function* () {
      const handler = yield* makeHandler({ allowedOrigins: [origin] })
      const request = (path: string, allowedOrigin?: string) =>
        new Request(`https://cloud.example.com${path}`, {
          method: "POST",
          headers: {
            "cf-access-jwt-assertion": "dashboard-fixture",
            "content-type": "application/json",
            ...(allowedOrigin === undefined ? {} : { origin: allowedOrigin }),
          },
          body: JSON.stringify({
            id: "dashboard-task",
            title: "Dashboard",
            description: "",
            project: null,
            priority: 0,
          }),
        })
      expect((yield* handler(request("/api/todos"))).status).toBe(403)
      expect(
        (yield* handler(request("/api/todos", "https://evil.example.com")))
          .status,
      ).toBe(403)
      expect((yield* handler(request("/api/todos", origin))).status).toBe(200)
      expect((yield* handler(request("/mcp"))).status).toBe(403)
      expect((yield* handler(request("/mcp", origin))).status).toBe(403)
      expect(
        (yield* handler(request("/api/machines/register", origin))).status,
      ).toBe(401)
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          auth,
          CredentialCryptoLive,
          execution,
          Workspace.layer.pipe(Layer.provide(database)),
          Persistence.layer.pipe(Layer.provide(database)),
        ),
      ),
      Effect.scoped,
    ),
  )
})

it("serves stateless MCP discovery and task calls without exposing worker-only protocols or credential issuance", async () => {
  const discovery = await rpc("tools/list")
  expect(discovery.status, await discovery.clone().text()).toBe(200)
  const listed = await decoded(
    discovery,
    Schema.Struct({
      result: Schema.Struct({
        tools: Schema.Array(Schema.Struct({ name: Schema.String })),
      }),
    }),
  )
  const names = listed.result.tools.map((tool) => tool.name)
  expect(names).toContain("todosCapture")
  expect(names).toContain("notesGet")
  expect(names).toContain("catalog_get")
  expect(names).toContain("metadata_get")
  expect(names).toContain("metadata_set_handoff")
  expect(names).toContain("memorySnapshot")
  expect(names).toContain("memoryNoteSync")
  expect(names).toContain("activityRecent")
  expect(names).toContain("hostStatus")
  expect(names).toContain("sentryAlertsList")
  expect(names).toContain("pullRequestsList")
  expect(names).toContain("pullRequestsDetail")
  expect(
    names.some((name) =>
      /(^|_)(claim|checkpoint|interrupt|reconcile|heartbeat|capabilities|snapshot|ingest|events|work)(_|$)/i.test(
        name,
      ),
    ),
  ).toBe(false)
  expect(
    names.some((name) =>
      /client|credential|secret|rotate|token|issue/i.test(name),
    ),
  ).toBe(false)
  const capture = await rpc("tools/call", {
    name: "todosCapture",
    arguments: {
      id: "mcp-task",
      title: "MCP captured",
      description: "",
      project: null,
      priority: 1,
    },
  })
  expect(capture.status).toBe(200)
  const result = await decoded(
    capture,
    Schema.Struct({
      result: Schema.Struct({ isError: Schema.optionalKey(Schema.Boolean) }),
    }),
  )
  expect(result.result.isError).not.toBe(true)
  const metadata = await decoded(
    await send("/api/metadata/get", { kind: "task", id: "mcp-task" }),
    M.Entry,
  )
  expect(metadata.authoredBy).toBe("agent")
  const changed = await rpc("tools/call", {
    name: "metadata_set_handoff",
    arguments: {
      kind: "task",
      id: "mcp-task",
      expectedRevision: metadata.revision,
      handoff: "ready_for_agent",
    },
  })
  expect(await changed.text()).not.toContain('"isError":true')
  expect(
    (
      await decoded(
        await send("/api/metadata/get", { kind: "task", id: "mcp-task" }),
        M.Entry,
      )
    ).handoff,
  ).toBe("ready_for_agent")
  expect(
    (
      await send("/api/metadata/set-handoff", {
        kind: "task",
        id: "mcp-task",
        expectedRevision: metadata.revision,
        handoff: "none",
      })
    ).status,
  ).toBe(409)
  expect(
    (
      await send(
        "/api/metadata/get",
        { kind: "task", id: "mcp-task" },
        "wrong-token",
      )
    ).status,
  ).toBe(401)
  const filtered = await rpc("tools/call", {
    name: "metadata_list",
    arguments: {
      kind: "task",
      authoredBy: "agent",
      handoff: "ready_for_agent",
      limit: 10,
    },
  })
  expect(await filtered.text()).toContain("mcp-task")
  const note = await decoded(
    await send("/api/notes/capture", {
      id: "http-note",
      title: "Note",
      body: "",
      project: null,
    }),
    N.Note,
  )
  expect(Object.hasOwn(note, "authoredBy")).toBe(false)
  expect(
    (
      await decoded(
        await send("/api/metadata/get", { kind: "note", id: "http-note" }),
        M.Entry,
      )
    ).authoredBy,
  ).toBe("unknown")
  const tasks = await decoded(
    await send("/api/todos/list", { limit: 10 }),
    T.Page,
  )
  expect(tasks.tasks.map((task) => task.id)).toEqual(["mcp-task"])
  const invalid = await rpc("tools/call", {
    name: "todosCapture",
    arguments: {
      id: "invalid",
      title: "Invalid",
      description: "",
      project: null,
      priority: 1,
      execute: true,
    },
  })
  expect(await invalid.text()).not.toContain('"isError":false')
  const unchanged = await decoded(
    await send("/api/todos/list", { limit: 10 }),
    T.Page,
  )
  expect(unchanged.tasks).toHaveLength(1)
  const requests = await env.DB.prepare(
    "SELECT count(*) AS total FROM execution_requests",
  ).first()
  expect(requests?.total).toBe(0)
  const oversized = await worker.fetch(
    new Request("https://cloud.example.com/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${ownerToken}`,
        "content-type": "application/json",
      },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          for (let index = 0; index < 17; index++)
            controller.enqueue(new Uint8Array(4096))
          controller.close()
        },
      }),
    }),
    bindings,
  )
  expect(oversized.status).toBe(413)
})
