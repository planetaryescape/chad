import { request } from "node:http"
import * as NodeServices from "@effect/platform-node/NodeServices"
import {
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Redacted,
  Schema,
  type Scope,
} from "effect"
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientResponse,
} from "effect/http"
import { KeyValueStore } from "effect/persistence"
import { expect, test } from "vitest"
import * as Activity from "../../dist/Activity.js"
import { PluginContext } from "../../dist/Plugin.js"
import { start } from "../../dist/plugins/todos/Http.js"
import { Notes } from "../../dist/plugins/todos/Notes.js"
import { Catalog } from "../../dist/plugins/todos/Catalog.js"
import * as CatalogModel from "../../dist/plugins/todos/CatalogModel.js"
import { Todos } from "../../dist/plugins/todos/Todos.js"

const token = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG"
const login = "owner@example.invalid"
const browser = { host: "todos.local", "tailscale-user-login": login }
const bearer = { host: "todos.local", authorization: `Bearer ${token}` }
const origin = "https://todos.local"

class FixtureFailure extends Schema.TaggedError<FixtureFailure>()(
  "DashboardFixtureFailure",
  { cause: Schema.Defect() },
) {}

const send = (
  port: number,
  path: string,
  headers: Readonly<Record<string, string>> = browser,
  method = "GET",
  body?: string,
) =>
  Effect.tryPromise({
    try: (signal) =>
      new Promise<{
        status: number
        text: string
        headers: Readonly<Record<string, string | string[] | undefined>>
      }>((resolve, reject) => {
        const outgoing = request(
          { host: "127.0.0.1", port, path, signal, method, headers },
          (incoming) => {
            const chunks: Array<Buffer> = []
            incoming.on("data", (chunk: Buffer) => chunks.push(chunk))
            incoming.on("error", reject)
            incoming.on("end", () =>
              resolve({
                status: incoming.statusCode ?? 0,
                text: Buffer.concat(chunks).toString("utf8"),
                headers: incoming.headers,
              }),
            )
          },
        )
        outgoing.on("error", reject)
        outgoing.end(body)
      }),
    catch: (cause) => new FixtureFailure({ cause }),
  })

const store = Layer.effect(
  PluginContext,
  Effect.gen(function* () {
    return {
      name: "todos",
      owners: [],
      store: yield* KeyValueStore.KeyValueStore,
    }
  }),
).pipe(Layer.provide(KeyValueStore.layerMemory))
const fixture = <A, E>(
  run: Effect.Effect<
    A,
    E,
    | Todos
    | Notes
    | Catalog
    | PluginContext
    | Scope.Scope
    | FileSystem.FileSystem
    | Path.Path
  >,
) =>
  Effect.scoped(run).pipe(
    Effect.provide(
      Layer.merge(
        Layer.mergeAll(Todos.layer, Notes.layer, Catalog.layer).pipe(
          Layer.provideMerge(store),
        ),
        NodeServices.layer,
      ),
    ),
  )
const base = {
  token: Redacted.make(token),
  allowedHosts: ["todos.local"],
  allowedOrigins: [origin],
  browserLogin: Redacted.make(login),
  privateHostPublish: true,
  port: 0,
}
const tcp = Effect.fnUntraced(function* (options: Parameters<typeof start>[0]) {
  const address = yield* start(options)
  if (address._tag === "UnixPathAddress") {
    return yield* Effect.die(new Error("Expected TCP address"))
  }
  return address.port
})

test("browser identity is opt-in, host/origin guarded and never authorizes MCP; dashboard files cannot escape their root", async () => {
  await Effect.runPromise(
    fixture(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const directory = yield* fs.makeTempDirectoryScoped()
        const root = path.join(directory, "dashboard")
        yield* fs.makeDirectory(path.join(root, "assets"), { recursive: true })
        yield* fs.writeFileString(
          path.join(root, "index.html"),
          "<main>Chad</main>",
        )
        yield* fs.writeFileString(path.join(root, "assets/app.js"), "export {}")
        yield* fs.writeFileString(
          path.join(root, "assets/app.css"),
          "main { color: red }",
        )
        yield* fs.writeFile(
          path.join(root, "assets/face.woff2"),
          new Uint8Array([119, 79, 70, 50]),
        )
        yield* fs.writeFileString(
          path.join(directory, "secret.js"),
          "private-file",
        )
        yield* fs.symlink(
          path.join(directory, "secret.js"),
          path.join(root, "assets/escape.js"),
        )
        yield* fs.writeFile(
          path.join(root, "assets/large.js"),
          new Uint8Array(2 * 1024 * 1024 + 1),
        )
        const port = yield* tcp({ ...base, dashboardDirectory: root })
        const html = yield* send(port, "/")
        expect(html.status).toBe(200)
        expect(html.text).toBe("<main>Chad</main>")
        expect(html.text).not.toContain(token)
        expect(html.headers["content-type"]).toBe("text/html; charset=utf-8")
        expect(html.headers["cache-control"]).toContain("private")
        expect(html.headers["x-content-type-options"]).toBe("nosniff")
        expect(html.headers["referrer-policy"]).toBe("no-referrer")
        expect(html.headers["content-security-policy"]).toContain(
          "script-src 'self'",
        )
        expect(html.headers["content-security-policy"]).toContain(
          "frame-ancestors 'none'",
        )
        expect(html.headers["access-control-allow-origin"]).toBeUndefined()
        expect(
          (yield* send(port, "/assets/app.js")).headers["content-type"],
        ).toBe("text/javascript; charset=utf-8")
        expect(
          (yield* send(port, "/assets/app.css")).headers["content-type"],
        ).toBe("text/css; charset=utf-8")
        expect(
          (yield* send(port, "/assets/face.woff2")).headers["content-type"],
        ).toBe("font/woff2")
        for (const route of [
          "/assets/escape.js",
          "/assets/../secret.js",
          "/assets/%2e%2e/secret.js",
          "/assets/%2fsecret.js",
          "/assets/.env",
          "/api/missing",
          "/index.html/unknown",
        ]) {
          const result = yield* send(port, route, bearer)
          expect(result.status).toBe(404)
          expect(result.text).not.toContain("private-file")
          expect(result.text).not.toContain("<main>")
        }
        expect((yield* send(port, "/assets/large.js")).status).toBe(413)
        expect((yield* send(port, "/index.html", browser, "HEAD")).text).toBe(
          "",
        )
        for (const route of [
          "/notes",
          "/activity",
          "/host",
          "/sentry",
          "/memory",
          "/pull-requests",
          "/pull-requests/team/app/12",
        ]) {
          const page = yield* send(port, route)
          expect(page.status).toBe(200)
          expect(page.text).toBe("<main>Chad</main>")
          expect(
            (yield* send(port, route, { host: "todos.local" })).status,
          ).toBe(401)
        }
        for (const route of [
          "/",
          "/api/todos",
          "/api/catalog",
          "/api/activity",
          "/api/host",
          "/api/sentry",
          "/api/memory",
          "/api/memory/add",
        ]) {
          expect(
            (yield* send(port, route, { host: "todos.local" })).status,
          ).toBe(401)
        }
        const memoryUnconfigured = yield* send(port, "/api/memory")
        expect(memoryUnconfigured.status).toBe(503)
        expect(memoryUnconfigured.text).toBe(
          '{"error":{"reason":"not_configured"}}',
        )
        const memoryActionUnconfigured = yield* send(
          port,
          "/api/memory/add",
          { ...browser, origin, "content-type": "application/json" },
          "POST",
          "{}",
        )
        expect(memoryActionUnconfigured.status).toBe(503)
        expect(memoryActionUnconfigured.text).toBe(
          '{"error":{"reason":"not_configured"}}',
        )
        expect(
          (yield* send(port, "/api/todos", {
            ...browser,
            "tailscale-user-login": "other@example.invalid",
          })).status,
        ).toBe(401)
        for (const extra of [
          { host: "attacker.invalid" },
          { origin: "https://attacker.invalid" },
          { origin: "null" },
        ]) {
          expect(
            (yield* send(port, "/api/todos", { ...browser, ...extra })).status,
          ).toBe(403)
        }
        for (const route of ["/mcp", "/api/../mcp", "/api/%2e%2e/mcp"]) {
          expect((yield* send(port, route)).status).toBe(401)
        }
        expect(
          (yield* send(port, "/api/todos/capture", browser, "POST", "{}"))
            .status,
        ).toBe(403)
        const capture = yield* send(
          port,
          "/api/todos/capture",
          { ...browser, origin, "content-type": "application/json" },
          "POST",
          JSON.stringify({
            id: "browser",
            title: "Browser capture",
            description: "",
            project: null,
            priority: 0,
          }),
        )
        expect(capture.status).toBe(200)
        expect(
          (yield* (yield* Todos).list({ limit: 100 })).tasks,
        ).toMatchObject([{ id: "browser", revision: 1 }])
        yield* (yield* Notes).capture({
          id: "browser-note",
          title: "Sample design",
          body: "Sample reference content",
          project: "legacy-sample",
        })
        const originalTasks = yield* send(port, "/api/todos")
        const originalNote = yield* send(port, "/api/notes/get?id=browser-note")
        const writeHeaders = {
          ...browser,
          origin,
          cookie: "sample-session=not-an-authentication-mechanism",
          "content-type": "application/json",
        }
        expect(
          (yield* send(port, "/api/catalog", {
            host: "todos.local",
            cookie: "sample-session=not-an-authentication-mechanism",
          })).status,
        ).toBe(401)
        expect(
          (yield* send(
            port,
            "/api/catalog/project-create",
            browser,
            "POST",
            "{}",
          )).status,
        ).toBe(403)
        expect(
          (yield* send(
            port,
            "/api/catalog/project-create",
            {
              ...writeHeaders,
              origin: "https://attacker.invalid",
            },
            "POST",
            "{}",
          )).status,
        ).toBe(403)
        const writes = [
          {
            path: "project-create",
            value: {
              id: "sample-effort",
              name: "Sample effort",
              description: "Not a repository",
              expectedRevision: 1,
            },
          },
          {
            path: "tag-create",
            value: {
              id: "sample-tag",
              name: " Sample Reference ",
              expectedRevision: 2,
            },
          },
          {
            path: "project-attach",
            value: {
              projectId: "sample-effort",
              entity: { kind: "task", id: "browser" },
              expectedRevision: 3,
            },
          },
          {
            path: "project-attach",
            value: {
              projectId: "sample-effort",
              entity: { kind: "note", id: "browser-note" },
              expectedRevision: 4,
            },
          },
          {
            path: "tag-attach",
            value: {
              tagId: "sample-tag",
              entity: { kind: "project", id: "sample-effort" },
              expectedRevision: 5,
            },
          },
          {
            path: "relationship-attach",
            value: {
              kind: "relates_to",
              from: { kind: "task", id: "browser" },
              to: { kind: "note", id: "browser-note" },
              expectedRevision: 6,
            },
          },
        ]
        for (const write of writes) {
          const result = yield* send(
            port,
            `/api/catalog/${write.path}`,
            writeHeaders,
            "POST",
            JSON.stringify(write.value),
          )
          expect(result.status).toBe(200)
          expect(result.headers["cache-control"]).toContain("no-store")
          expect(result.headers["set-cookie"]).toBeUndefined()
          expect(result.text).not.toContain(token)
        }
        const catalogRead = yield* send(port, "/api/catalog", writeHeaders)
        const snapshot = yield* Schema.decodeEffect(
          Schema.fromJsonString(CatalogModel.Snapshot),
        )(catalogRead.text)
        expect(snapshot).toMatchObject({
          revision: 7,
          tags: [{ id: "sample-tag", name: "sample reference" }],
          memberships: [
            {
              projectId: "sample-effort",
              entity: { kind: "note", id: "browser-note" },
            },
            {
              projectId: "sample-effort",
              entity: { kind: "task", id: "browser" },
            },
          ],
          relationships: [
            {
              kind: "relates_to",
              from: { kind: "note", id: "browser-note" },
              to: { kind: "task", id: "browser" },
            },
          ],
        })
        const firstQuery = yield* send(
          port,
          "/api/catalog/query",
          writeHeaders,
          "POST",
          JSON.stringify({ projectId: "sample-effort", limit: 1 }),
        )
        const firstPage = yield* Schema.decodeEffect(
          Schema.fromJsonString(CatalogModel.Page),
        )(firstQuery.text)
        expect(firstPage).toMatchObject({
          nodes: [
            { entity: { kind: "note", id: "browser-note" }, revision: 1 },
          ],
          next: "note:browser-note",
        })
        const secondQuery = yield* send(
          port,
          "/api/catalog/query",
          writeHeaders,
          "POST",
          JSON.stringify({
            projectId: "sample-effort",
            after: firstPage.next,
            limit: 1,
          }),
        )
        const secondPage = yield* Schema.decodeEffect(
          Schema.fromJsonString(CatalogModel.Page),
        )(secondQuery.text)
        expect(secondPage).toMatchObject({
          nodes: [{ entity: { kind: "task", id: "browser" }, revision: 1 }],
          next: null,
        })
        const neighborhood = yield* send(
          port,
          "/api/catalog/neighborhood",
          writeHeaders,
          "POST",
          JSON.stringify({
            root: { kind: "project", id: "sample-effort" },
            depth: 1,
            limit: 2,
          }),
        )
        const graph = yield* Schema.decodeEffect(
          Schema.fromJsonString(CatalogModel.Neighborhood),
        )(neighborhood.text)
        expect(graph).toMatchObject({
          nodes: [
            { entity: { kind: "note", id: "browser-note" } },
            { entity: { kind: "project", id: "sample-effort" } },
          ],
          relationships: [],
          memberships: [
            {
              projectId: "sample-effort",
              entity: { kind: "note", id: "browser-note" },
            },
          ],
          truncated: true,
        })
        expect((yield* send(port, "/api/todos")).text).toBe(originalTasks.text)
        expect((yield* send(port, "/api/notes/get?id=browser-note")).text).toBe(
          originalNote.text,
        )
        const bearerOnly = yield* tcp({
          ...base,
          browserLogin: undefined,
          dashboardDirectory: root,
        })
        expect((yield* send(bearerOnly, "/")).status).toBe(401)
        expect((yield* send(bearerOnly, "/", bearer)).status).toBe(200)
        const invalid = yield* start({
          ...base,
          privateHostPublish: false,
        }).pipe(Effect.result)
        expect(invalid._tag).toBe("Failure")
      }),
    ),
  )
})

test("fixed read-only upstreams bound JSON and pagination, isolate credentials and sanitize refusals", async () => {
  const requests: Array<{
    url: string
    method: string
    authorization: string | undefined
    cookie: string | undefined
    login: string | undefined
    redirect: string | undefined
  }> = []
  let status = 200
  let body = '{"available":true}'
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      const options = Option.getOrUndefined(
        yield* Effect.serviceOption(FetchHttpClient.RequestInit),
      )
      requests.push({
        url: url.toString(),
        method: request.method,
        authorization: request.headers["authorization"],
        cookie: request.headers["cookie"],
        login: request.headers["tailscale-user-login"],
        redirect: options?.redirect,
      })
      if (status === -1) {
        return yield* new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({
            request,
            cause: "upstream-private-transport-error",
          }),
        })
      }
      return HttpClientResponse.fromWeb(
        request,
        new Response(body, {
          status,
          headers: {
            "content-type": "application/json",
            location: "https://attacker.invalid",
          },
        }),
      )
    }),
  )
  await Effect.runPromise(
    fixture(
      Effect.gen(function* () {
        const port = yield* tcp({
          ...base,
          hostToken: Redacted.make("upstream-host-secret"),
          sentryToken: Redacted.make("upstream-sentry-secret"),
        })
        const missing = yield* tcp(base)
        expect((yield* send(missing, "/api/host")).text).toBe(
          '{"error":{"reason":"not_configured"}}',
        )
        expect((yield* send(missing, "/api/sentry")).status).toBe(503)
        expect(
          (yield* send(port, "/api/host", {
            ...browser,
            cookie: "browser-cookie",
          })).text,
        ).toBe('{"available":true}')
        expect(
          (yield* send(port, "/api/sentry?limit=7&after=issue-42")).status,
        ).toBe(200)
        expect(requests).toEqual([
          {
            url: "http://127.0.0.1:8790/api/host",
            method: "GET",
            authorization: "Bearer upstream-host-secret",
            cookie: undefined,
            login: undefined,
            redirect: "manual",
          },
          {
            url: "http://127.0.0.1:8789/api/sentry?limit=7&after=issue-42",
            method: "GET",
            authorization: "Bearer upstream-sentry-secret",
            cookie: undefined,
            login: undefined,
            redirect: "manual",
          },
        ])
        for (const route of [
          "/api/host?url=https://attacker.invalid",
          "/api/host?limit=1",
          "/api/host?limit=1&limit=2",
          "/api/sentry?limit=101",
          "/api/sentry?limit=1&limit=2",
          "/api/sentry?after=",
          "/api/sentry?after=first&after=second",
          "/api/sentry?token=caller-secret",
        ]) {
          const rejected = yield* send(port, route)
          expect(rejected.status, route).toBe(400)
          expect(rejected.text, route).toBe(
            '{"error":{"reason":"invalid_input"}}',
          )
        }
        expect(requests).toHaveLength(2)
        expect(
          (yield* send(port, "/api/host", { ...browser, origin }, "POST"))
            .status,
        ).toBe(404)
        expect(requests).toHaveLength(2)
        for (const refused of [401, 500, 302]) {
          status = refused
          body = "upstream-host-secret provider-private-error"
          const result = yield* send(port, "/api/host")
          expect(result.status).toBe(503)
          expect(result.text).toBe(
            '{"error":{"reason":"upstream_unavailable"}}',
          )
        }
        status = -1
        const unavailable = yield* send(port, "/api/host")
        expect(unavailable.status).toBe(503)
        expect(unavailable.text).toBe(
          '{"error":{"reason":"upstream_unavailable"}}',
        )
        status = 200
        for (const invalid of [
          "not-json",
          JSON.stringify("x".repeat(1024 * 1024)),
        ]) {
          body = invalid
          const result = yield* send(port, "/api/sentry")
          expect(result.status).toBe(503)
          expect(result.text).not.toContain("upstream-sentry-secret")
        }
      }).pipe(Effect.provideService(HttpClient.HttpClient, client)),
    ),
  )
})

test("activity uses its supplied service and bounded JSON cursors, exposing only metadata", async () => {
  const calls: Array<Activity.Recent> = []
  const page: Activity.Page = {
    turns: [
      {
        id: "turn-1",
        sessionId: "session-1",
        origin: "message",
        model: "claude/default",
        outcome: null,
        startedAt: 1000,
        endedAt: null,
      },
    ],
    next: { startedAt: 1000, sequence: 2 },
  }
  const supplied = Activity.Activity.of({
    recent: (input) => {
      calls.push(input)
      return Effect.succeed({
        ...page,
        turns: page.turns.map((turn) => ({
          ...turn,
          prompt: "private-message",
        })),
      })
    },
  })
  await Effect.runPromise(
    fixture(
      Effect.gen(function* () {
        const absent = yield* tcp(base)
        expect((yield* send(absent, "/api/activity")).text).toBe(
          '{"error":{"reason":"not_configured"}}',
        )
        const port = yield* tcp(base).pipe(
          Effect.provideService(Activity.Activity, supplied),
        )
        expect(
          (yield* send(port, "/api/activity", { host: "todos.local" })).status,
        ).toBe(401)
        expect(calls).toEqual([])
        const first = yield* send(port, "/api/activity")
        expect(first.status).toBe(200)
        expect(JSON.parse(first.text)).toEqual(page)
        expect(first.text).not.toContain("private-message")
        const before = { startedAt: 1000, sequence: 2 }
        const next = yield* send(
          port,
          `/api/activity?limit=7&before=${encodeURIComponent(JSON.stringify(before))}`,
        )
        expect(next.status).toBe(200)
        expect(calls).toEqual([{ limit: 20 }, { limit: 7, before }])
        for (const query of [
          "limit=101",
          "before=invalid",
          "before=%7B%7D",
          "unknown=x",
        ]) {
          expect((yield* send(port, `/api/activity?${query}`)).status).toBe(400)
        }
        expect(calls).toHaveLength(2)
        const failing = yield* tcp(base).pipe(
          Effect.provideService(
            Activity.Activity,
            Activity.Activity.of({
              recent: () =>
                Effect.fail(
                  new Activity.Unavailable({ reason: "unavailable" }),
                ),
            }),
          ),
        )
        const result = yield* send(failing, "/api/activity")
        expect(result.status).toBe(503)
        expect(result.text).toBe('{"error":{"reason":"unavailable"}}')
      }),
    ),
  )
})
