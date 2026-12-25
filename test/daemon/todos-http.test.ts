import { request, type IncomingHttpHeaders } from "node:http"
import * as NodeServices from "@effect/platform-node/NodeServices"
import {
  ConfigProvider,
  Effect,
  Layer,
  Redacted,
  Schema,
  type Scope,
} from "effect"
import { KeyValueStore } from "effect/persistence"
import { expect, test } from "vitest"
import { PluginContext } from "../../dist/Plugin.js"
import { server, start } from "../../dist/plugins/todos/Http.js"
import { Page, Todo, Todos } from "../../dist/plugins/todos/Todos.js"
import { Notes } from "../../dist/plugins/todos/Notes.js"
import { Catalog } from "../../dist/plugins/todos/Catalog.js"
import * as CatalogModel from "../../dist/plugins/todos/CatalogModel.js"
import * as Note from "../../dist/plugins/todos/Note.js"

const token = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG"
const headers = {
  host: "todos.local",
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
}

interface Reply {
  readonly status: number
  readonly headers: IncomingHttpHeaders
  readonly text: string
}

class HttpFixtureFailure extends Schema.TaggedError<HttpFixtureFailure>()(
  "HttpFixtureFailure",
  { cause: Schema.Defect() },
) {}

const send = (
  port: number,
  path: string,
  options: {
    readonly method?: string
    readonly headers?: Readonly<Record<string, string>>
    readonly body?: string
  } = {},
) =>
  Effect.tryPromise({
    try: (signal) =>
      new Promise<Reply>((resolve, reject) => {
        const outgoing = request(
          {
            host: "127.0.0.1",
            port,
            path,
            signal,
            method: options.method ?? "GET",
            headers: options.headers ?? headers,
          },
          (incoming) => {
            const chunks: Array<Buffer> = []
            incoming.on("data", (chunk: Buffer) => chunks.push(chunk))
            incoming.on("error", reject)
            incoming.on("end", () =>
              resolve({
                status: incoming.statusCode ?? 0,
                headers: incoming.headers,
                text: Buffer.concat(chunks).toString("utf8"),
              }),
            )
          },
        )
        outgoing.on("error", reject)
        outgoing.end(options.body)
      }),
    catch: (cause) => new HttpFixtureFailure({ cause }),
  })

const post = (port: number, path: string, value: unknown) =>
  send(port, path, { method: "POST", body: JSON.stringify(value) })

const fixture = <A, E>(
  run: (
    port: number,
  ) => Effect.Effect<
    A,
    E,
    Todos | Notes | Catalog | PluginContext | Scope.Scope
  >,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const address = yield* start({
          token: Redacted.make(token),
          allowedHosts: ["todos.local"],
          allowedOrigins: ["https://todos.example.invalid"],
          port: 0,
        })
        if (address._tag === "UnixPathAddress") {
          return yield* Effect.die(new Error("Expected loopback TCP"))
        }
        return yield* run(address.port)
      }).pipe(
        Effect.provide(
          Layer.merge(
            Layer.mergeAll(Todos.layer, Notes.layer, Catalog.layer).pipe(
              Layer.provideMerge(
                Layer.effect(
                  PluginContext,
                  Effect.gen(function* () {
                    return {
                      name: "todos",
                      owners: [],
                      store: yield* KeyValueStore.KeyValueStore,
                    }
                  }),
                ).pipe(Layer.provide(KeyValueStore.layerMemory)),
              ),
            ),
            NodeServices.layer,
          ),
        ),
      ),
    ),
  )

const RpcTools = Schema.Struct({
  result: Schema.Struct({
    tools: Schema.Array(Schema.Struct({ name: Schema.String })),
  }),
})
const RpcCall = Schema.Struct({
  result: Schema.Struct({
    content: Schema.Array(
      Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
    ),
    isError: Schema.optionalKey(Schema.Boolean),
  }),
})

test("private HTTP rejects unauthenticated discovery, unapproved hosts and origins, and oversized bodies", async () => {
  await fixture((port) =>
    Effect.gen(function* () {
      for (const denied of [
        { path: "/health", method: "GET", rpc: undefined },
        { path: "/api/todos", method: "GET", rpc: undefined },
        { path: "/api/notes", method: "GET", rpc: undefined },
        { path: "/api/notes/get?id=private", method: "GET", rpc: undefined },
        { path: "/api/notes/capture", method: "POST", rpc: undefined },
        { path: "/api/catalog", method: "GET", rpc: undefined },
        { path: "/api/catalog/project-create", method: "POST", rpc: undefined },
        { path: "/api/catalog/neighborhood", method: "POST", rpc: undefined },
        { path: "/mcp", method: "POST", rpc: "initialize" },
        { path: "/mcp", method: "POST", rpc: "tools/list" },
      ]) {
        const rejected = yield* send(port, denied.path, {
          method: denied.method,
          headers: { host: "todos.local", authorization: "Bearer wrong" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: denied.rpc }),
        })
        expect(rejected.status).toBe(401)
        expect(rejected.text).toBe("")
      }
      expect(
        (yield* send(port, "/health", { headers: { host: "todos.local" } }))
          .status,
      ).toBe(401)
      for (const extra of [
        { host: "attacker.invalid" },
        { origin: "https://attacker.invalid" },
        { origin: "null" },
      ]) {
        expect(
          (yield* send(port, "/mcp", { headers: { ...headers, ...extra } }))
            .status,
        ).toBe(403)
      }
      const health = yield* send(port, "/health", {
        headers: { ...headers, origin: "https://todos.example.invalid" },
      })
      expect(health.status).toBe(200)
      expect(JSON.parse(health.text)).toEqual({ ok: true })
      expect((yield* send(port, "/health", { method: "HEAD" })).text).toBe("")
      for (const path of ["/api/todos/capture", "/mcp"]) {
        expect(
          (yield* send(port, path, {
            method: "POST",
            headers: {
              ...headers,
              "content-length": String(64 * 1024 + 1),
            },
            body: " ".repeat(64 * 1024 + 1),
          })).status,
        ).toBe(413)
      }
      expect(
        (yield* post(port, "/api/todos/capture", { id: "missing-fields" }))
          .status,
      ).toBe(400)
      expect((yield* send(port, "/api/todos?limit=101")).status).toBe(400)
      expect(
        (yield* post(port, "/api/todos/capture", {
          id: "chunked",
          title: "x".repeat(64 * 1024),
        })).status,
      ).toBe(413)
    }),
  )
})

test("REST, native writers and both MCP revisions share one revision-checked todo workspace", async () => {
  await fixture((port) =>
    Effect.gen(function* () {
      const todos = yield* Todos
      yield* todos.capture({
        id: "native",
        title: "Native capture",
        description: "",
        project: "chad",
        priority: 1,
      })
      const captured = yield* post(port, "/api/todos/capture", {
        id: "http",
        title: "HTTP capture",
        description: "",
        project: "chad",
        priority: 2,
      })
      expect(captured.status).toBe(200)
      expect(
        yield* Schema.decodeEffect(Schema.fromJsonString(Todo))(captured.text),
      ).toMatchObject({ id: "http", revision: 1 })
      const listed = yield* send(port, "/api/todos?project=chad&limit=1")
      expect(
        yield* Schema.decodeEffect(Schema.fromJsonString(Page))(listed.text),
      ).toMatchObject({ tasks: [{ id: "http" }], next: "http" })
      const continuation = yield* send(
        port,
        "/api/todos?project=chad&limit=1&after=http",
      )
      expect(
        yield* Schema.decodeEffect(Schema.fromJsonString(Page))(
          continuation.text,
        ),
      ).toMatchObject({ tasks: [{ id: "native" }], next: null })
      const searched = yield* send(port, "/api/todos?query=HTTP&state=open")
      expect(
        yield* Schema.decodeEffect(Schema.fromJsonString(Page))(searched.text),
      ).toMatchObject({ tasks: [{ id: "http" }], next: null })
      const closedSearch = yield* send(port, "/api/todos?state=closed")
      expect(
        yield* Schema.decodeEffect(Schema.fromJsonString(Page))(
          closedSearch.text,
        ),
      ).toMatchObject({ tasks: [], next: null })
      const triaged = yield* post(port, "/api/todos/triage", {
        changes: [
          {
            _tag: "SetStatus",
            id: "http",
            expectedRevision: 1,
            status: "waiting",
          },
        ],
      })
      expect(triaged.status).toBe(200)
      const raced = yield* Effect.all(
        [
          todos
            .complete({ id: "http", expectedRevision: 2 })
            .pipe(Effect.result),
          post(port, "/api/todos/cancel", {
            id: "http",
            expectedRevision: 2,
          }),
        ],
        { concurrency: "unbounded" },
      )
      expect(
        Number(raced[0]._tag === "Success") + Number(raced[1].status === 200),
      ).toBe(1)
      expect([200, 409]).toContain(raced[1].status)
      expect(
        (yield* post(port, "/api/todos/triage", {
          changes: [{ _tag: "Complete", id: "native", expectedRevision: 99 }],
        })).status,
      ).toBe(409)

      const initialized = yield* post(port, "/mcp", {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "todos-test", version: "1" },
        },
      })
      expect(initialized.status).toBe(200)
      const session = yield* Schema.decodeUnknownEffect(Schema.String)(
        initialized.headers["mcp-session-id"],
      )
      const legacyHeaders = {
        ...headers,
        "mcp-session-id": session,
        "mcp-protocol-version": "2025-11-25",
      }
      expect(
        (yield* send(port, "/mcp", {
          method: "POST",
          headers: legacyHeaders,
          body: JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/initialized",
          }),
        })).status,
      ).toBe(202)
      const discovery = yield* send(port, "/mcp", {
        method: "POST",
        headers: legacyHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      })
      expect(discovery.status).toBe(200)
      const discovered = yield* Schema.decodeEffect(
        Schema.fromJsonString(RpcTools),
      )(discovery.text)
      const names = discovered.result.tools.map((tool) => tool.name)
      expect(names.sort()).toEqual([
        "catalog_get",
        "catalog_legacy_map",
        "catalog_legacy_unmap",
        "catalog_neighborhood",
        "catalog_project_archive",
        "catalog_project_attach",
        "catalog_project_create",
        "catalog_project_detach",
        "catalog_project_edit",
        "catalog_project_restore",
        "catalog_query",
        "catalog_relationship_attach",
        "catalog_relationship_detach",
        "catalog_tag_attach",
        "catalog_tag_create",
        "catalog_tag_detach",
        "catalog_tag_rename",
        "notesArchive",
        "notesCapture",
        "notesEdit",
        "notesGet",
        "notesList",
        "notesRestore",
        "todosCancel",
        "todosCapture",
        "todosComplete",
        "todosEdit",
        "todosList",
        "todosSetStatus",
        "todosTriage",
      ])
      const completed = yield* send(port, "/mcp", {
        method: "POST",
        headers: legacyHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "todosComplete",
            arguments: { id: "native", expectedRevision: 1 },
          },
        }),
      })
      expect(completed.status).toBe(200)
      const completion = yield* Schema.decodeEffect(
        Schema.fromJsonString(RpcCall),
      )(completed.text)
      expect(completion.result.isError).not.toBe(true)
      const modern = yield* send(port, "/mcp", {
        method: "POST",
        headers: {
          ...headers,
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "tools/call",
          "mcp-name": "todosList",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "todosList",
            arguments: { limit: 100 },
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      })
      expect(modern.status).toBe(200)
      const called = yield* Schema.decodeEffect(Schema.fromJsonString(RpcCall))(
        modern.text,
      )
      const page = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Page),
      )(called.result.content[0]?.text)
      expect(page).toEqual(yield* todos.list({ limit: 100 }))
      expect(page.tasks).toEqual([
        expect.objectContaining({ id: "http", revision: 3 }),
        expect.objectContaining({ id: "native", status: "done", revision: 2 }),
      ])
      const createdProject = yield* post(port, "/api/catalog/project-create", {
        id: "effort",
        name: "Named effort",
        description: "Not a repo",
        expectedRevision: 1,
      })
      expect(createdProject.status).toBe(200)
      const catalog = yield* Catalog
      const beforeInvalid = yield* catalog.get({})
      const privateValue = "sample-private-excess-value"
      const malformed = [
        {
          name: "catalog_project_create",
          arguments: {
            id: "must-not-save",
            name: "Rejected",
            description: "",
            expectedRevision: 2,
            execute: privateValue,
          },
        },
        {
          name: "catalog_project_attach",
          arguments: {
            projectId: "effort",
            expectedRevision: 2,
            entity: { kind: "task", id: "native", execute: privateValue },
          },
        },
        {
          name: "catalog_relationship_attach",
          arguments: {
            kind: "relates_to",
            expectedRevision: 2,
            from: { kind: "task", id: "native", execute: privateValue },
            to: { kind: "project", id: "effort" },
          },
        },
        {
          name: "catalog_relationship_attach",
          arguments: {
            kind: "relates_to",
            expectedRevision: 2,
            from: { kind: "task", id: "native" },
            to: { kind: "project", id: "effort", execute: privateValue },
          },
        },
      ]
      for (const protocol of ["2025-11-25", "2026-07-28"]) {
        for (const call of malformed) {
          const modernProtocol = protocol === "2026-07-28"
          const invalid = yield* send(port, "/mcp", {
            method: "POST",
            headers: modernProtocol
              ? {
                  ...headers,
                  "mcp-protocol-version": protocol,
                  "mcp-method": "tools/call",
                  "mcp-name": call.name,
                }
              : legacyHeaders,
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 20,
              method: "tools/call",
              params: {
                ...call,
                ...(modernProtocol
                  ? {
                      _meta: {
                        "io.modelcontextprotocol/protocolVersion": protocol,
                        "io.modelcontextprotocol/clientCapabilities": {},
                      },
                    }
                  : {}),
              },
            }),
          })
          const error = yield* Schema.decodeEffect(
            Schema.fromJsonString(RpcCall),
          )(invalid.text)
          expect(error.result.isError).toBe(true)
          expect(invalid.text).not.toContain(privateValue)
          expect(invalid.text).not.toContain(token)
          expect(invalid.text).not.toContain("/home/")
          expect(yield* catalog.get({})).toEqual(beforeInvalid)
        }
      }
      expect(
        (yield* post(port, "/api/catalog/project-attach", {
          projectId: "effort",
          entity: { kind: "task", id: "native" },
          expectedRevision: 1,
        })).status,
      ).toBe(409)
      expect(
        (yield* post(port, "/api/catalog/project-attach", {
          projectId: "effort",
          entity: { kind: "task", id: "native" },
          expectedRevision: 2,
          execute: true,
        })).status,
      ).toBe(400)
      const associated = yield* send(port, "/mcp", {
        method: "POST",
        headers: legacyHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            name: "catalog_project_attach",
            arguments: {
              projectId: "effort",
              entity: { kind: "task", id: "native" },
              expectedRevision: 2,
            },
          },
        }),
      })
      expect(associated.status).toBe(200)
      const attachment = yield* Schema.decodeEffect(
        Schema.fromJsonString(RpcCall),
      )(associated.text)
      expect(attachment.result.isError).not.toBe(true)
      const catalogReply = yield* send(port, "/api/catalog")
      expect(catalogReply.status).toBe(200)
      const snapshot = yield* Schema.decodeEffect(
        Schema.fromJsonString(CatalogModel.Snapshot),
      )(catalogReply.text)
      expect(snapshot).toMatchObject({
        revision: 3,
        memberships: [
          { projectId: "effort", entity: { kind: "task", id: "native" } },
        ],
      })
      const queriedCatalog = yield* send(port, "/mcp", {
        method: "POST",
        headers: {
          ...headers,
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "tools/call",
          "mcp-name": "catalog_query",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: {
            name: "catalog_query",
            arguments: { projectId: "effort", state: "all", limit: 100 },
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      })
      expect(queriedCatalog.status).toBe(200)
      const queryResult = yield* Schema.decodeEffect(
        Schema.fromJsonString(RpcCall),
      )(queriedCatalog.text)
      const queryPage = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(CatalogModel.Page),
      )(queryResult.result.content[0]?.text)
      expect(queryPage).toMatchObject({
        revision: 3,
        nodes: [{ entity: { kind: "task", id: "native" }, revision: 2 }],
        next: null,
      })
      expect(yield* todos.list({ limit: 100 })).toEqual(page)
      expect((yield* send(port, "/api/catalog?unknown=1")).status).toBe(400)
      expect(
        (yield* post(port, "/api/catalog/neighborhood", {
          root: { kind: "project", id: "effort" },
          depth: 4,
          limit: 10,
        })).status,
      ).toBe(400)
      const { store } = yield* PluginContext
      yield* store.set("catalog.workspace", "broken")
      expect((yield* send(port, "/api/catalog")).text).toBe(
        '{"error":{"reason":"corrupt_store"}}',
      )
      yield* store.set("workspace", "broken")
      const unavailable = yield* send(port, "/api/todos")
      expect(unavailable.status).toBe(503)
      expect(unavailable.text).toBe('{"error":{"reason":"corrupt_store"}}')
    }),
  )
})

test("HTTP is disabled without credentials and enabled configuration fails closed", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* KeyValueStore.KeyValueStore
      const configured = server.pipe(
        Effect.provide([Todos.layer, Notes.layer, Catalog.layer]),
        Effect.provideService(PluginContext, {
          name: "todos",
          owners: [],
          store,
        }),
      )
      yield* configured.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({}),
        ),
      )
      for (const http of [
        { enabled: true },
        {
          enabled: true,
          token: "weak",
          allowedHosts: ["todos.local"],
          allowedOrigins: ["https://todos.example.invalid"],
        },
        {
          enabled: true,
          token,
          allowedHosts: ["*"],
          allowedOrigins: ["https://todos.example.invalid"],
        },
      ]) {
        const result = yield* configured.pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({ http }),
          ),
          Effect.result,
        )
        expect(result._tag).toBe("Failure")
      }
    }).pipe(
      Effect.provide(
        Layer.merge(KeyValueStore.layerMemory, NodeServices.layer),
      ),
    ),
  )
})

test("native, REST and MCP notes share revisions and reject invalid or corrupt writes", async () => {
  await fixture((port) =>
    Effect.gen(function* () {
      const notes = yield* Notes
      const input = {
        id: "reference",
        title: "Reference",
        body: "# SQLite",
        project: "chad",
      }
      yield* notes.capture(input)
      const get = yield* send(port, "/api/notes/get?id=reference")
      expect(get.status).toBe(200)
      expect(
        yield* Schema.decodeEffect(Schema.fromJsonString(Note.Note))(get.text),
      ).toEqual(yield* notes.get({ id: input.id }))
      expect(
        (yield* send(port, "/api/notes?query=sqlite&project=chad")).status,
      ).toBe(200)
      expect((yield* send(port, "/api/notes?limit=101")).status).toBe(400)
      expect((yield* send(port, "/api/notes/get?id=missing")).status).toBe(404)
      expect((yield* post(port, "/api/notes/capture", input)).status).toBe(409)
      expect(
        (yield* post(port, "/api/notes/edit", {
          ...input,
          expectedRevision: 9,
        })).status,
      ).toBe(409)
      expect(
        (yield* post(port, "/api/notes/capture", {
          ...input,
          id: "extra",
          unexpected: true,
        })).status,
      ).toBe(400)
      expect(
        (yield* post(port, "/api/notes/capture", {
          ...input,
          id: "large",
          body: "x".repeat(16001),
        })).status,
      ).toBe(400)
      expect(
        (yield* post(port, "/api/notes/edit", {
          ...input,
          body: "Edited over HTTP",
          expectedRevision: 1,
        })).status,
      ).toBe(200)

      const initialized = yield* post(port, "/mcp", {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "notes-test", version: "1" },
        },
      })
      const session = yield* Schema.decodeUnknownEffect(Schema.String)(
        initialized.headers["mcp-session-id"],
      )
      expect(
        (yield* send(port, "/mcp", {
          method: "POST",
          headers: {
            ...headers,
            "mcp-session-id": session,
            "mcp-protocol-version": "2025-11-25",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/initialized",
          }),
        })).status,
      ).toBe(202)
      for (const protocol of ["2025-11-25", "2026-07-28"]) {
        const reply = yield* send(port, "/mcp", {
          method: "POST",
          headers: {
            ...headers,
            ...(protocol === "2025-11-25" ? { "mcp-session-id": session } : {}),
            "mcp-protocol-version": protocol,
            "mcp-method": "tools/call",
            "mcp-name": "notesGet",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "notesGet",
              arguments: { id: input.id },
              ...(protocol === "2026-07-28"
                ? {
                    _meta: {
                      "io.modelcontextprotocol/protocolVersion": protocol,
                      "io.modelcontextprotocol/clientCapabilities": {},
                    },
                  }
                : {}),
            },
          }),
        })
        expect(reply.status, reply.text).toBe(200)
        const called = yield* Schema.decodeEffect(
          Schema.fromJsonString(RpcCall),
        )(reply.text)
        expect(called.result.isError).not.toBe(true)
        const note = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(Note.Note),
        )(called.result.content[0]?.text)
        expect(note).toMatchObject({ revision: 2, body: "Edited over HTTP" })
      }
      const raced = yield* Effect.all(
        [
          notes
            .edit({ ...input, body: "Native writer", expectedRevision: 2 })
            .pipe(Effect.result),
          post(port, "/api/notes/archive", {
            id: input.id,
            expectedRevision: 2,
          }),
        ],
        { concurrency: "unbounded" },
      )
      expect(
        Number(raced[0]._tag === "Success") + Number(raced[1].status === 200),
      ).toBe(1)
      const current = yield* notes.get({ id: input.id })
      if (current.state === "active") {
        expect(
          (yield* post(port, "/api/notes/archive", {
            id: input.id,
            expectedRevision: current.revision,
          })).status,
        ).toBe(200)
      }
      const archived = yield* notes.get({ id: input.id })
      expect((yield* send(port, "/api/notes")).text).toBe(
        '{"notes":[],"next":null}',
      )
      expect(
        (yield* post(port, "/api/notes/restore", {
          id: input.id,
          expectedRevision: archived.revision,
        })).status,
      ).toBe(200)

      const { store } = yield* PluginContext
      yield* store.set("notes.workspace", "broken")
      const unavailable = yield* send(port, "/api/notes")
      expect(unavailable.status).toBe(503)
      expect(unavailable.text).toBe('{"error":{"reason":"corrupt_store"}}')
      expect(
        (yield* post(port, "/api/notes/capture", {
          ...input,
          id: "do-not-overwrite",
        })).status,
      ).toBe(503)
      expect(yield* store.get("notes.workspace")).toBe("broken")
      expect((yield* send(port, "/api/todos")).status).toBe(200)
    }),
  )
})
