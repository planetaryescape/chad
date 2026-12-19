import { createServer } from "node:http"
import { Buffer } from "node:buffer"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { WorkerBundle } from "@alchemy.run/cloudflare/Workers/Sources/Rolldown"
import { readD1Migrations } from "@cloudflare/vitest-plugin"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as NodePath from "@effect/platform-node/NodePath"
import { Effect, Layer, Option, Schema } from "effect"
import { convertV4MiniflareOptions, Miniflare } from "miniflare"
import { register } from "tsx/esm/api"
import * as P from "../../src/execution/Protocol.ts"

export const ownerToken = "cross-runtime-owner-fixture-".repeat(3)
export const dashboardOrigin = "https://dashboard.example.com"
const cloudDirectory = fileURLToPath(new URL("../../", import.meta.url))

class BundleError extends Schema.TaggedError<BundleError>()(
  "E2EBundleError",
  {},
) {}
const buildWorker = Effect.gen(function* () {
  const bundle = yield* WorkerBundle
  const output = yield* bundle.build({
    id: "ExecutorE2EPublic",
    main: fileURLToPath(new URL("../../src/worker.ts", import.meta.url)),
    compatibility: {
      date: "2026-12-18",
      flags: ["nodejs_compat", "enable_request_signal"],
    },
    entry: { kind: "external" },
    stack: { name: "chad-executor-e2e", stage: "test" },
    extraOptions: { output: { codeSplitting: false, sourcemap: false } },
  })
  const entry = output.files[0]
  if (entry === undefined) return yield* new BundleError({})
  return typeof entry.content === "string"
    ? entry.content
    : new TextDecoder().decode(entry.content)
}).pipe(Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)))

export const buildRuntime = async (persistence: string) => {
  const script = await Effect.runPromise(buildWorker)
  await mkdir(`${cloudDirectory}/dist`, { recursive: true })
  const synthesis = await mkdtemp(`${cloudDirectory}/dist/e2e-production-`)
  const unregister = register()
  const pool = await (async () => {
    try {
      const { synthesizeProductionPool } = await import("./e2e-production.ts")
      return await Effect.runPromise(synthesizeProductionPool(synthesis))
    } finally {
      await unregister()
      await rm(synthesis, { recursive: true, force: true })
    }
  })()
  const create = () =>
    new Miniflare(
      convertV4MiniflareOptions({
        host: "127.0.0.1",
        port: 0,
        resourcePersistencePath: persistence,
        telemetry: { enabled: false },
        workers: [
          {
            name: "public",
            script,
            modules: true,
            compatibilityDate: "2026-12-18",
            compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
            d1Databases: { DB: "executor-e2e-workspace" },
            serviceBindings: { CLUSTER_POOL: "pool" },
            bindings: {
              OWNER_API_TOKEN: ownerToken,
              DASHBOARD_ORIGIN: dashboardOrigin,
              CLUSTER_GATEWAY_TOKEN: pool.bindings.CLUSTER_GATEWAY_TOKEN,
            },
          },
          {
            name: "pool",
            script: pool.script,
            modules: true,
            compatibilityDate: "2026-12-18",
            compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
            d1Databases: { DB: "executor-e2e-workspace" },
            durableObjects: pool.durableObjects,
            bindings: pool.bindings,
          },
        ],
      }),
    )
  let instance = create()
  try {
    await instance.ready
    const database = await instance.getD1Database("DB", "public")
    for (const migration of await readD1Migrations(
      `${cloudDirectory}/migrations`,
    )) {
      await database.batch(
        migration.queries.map((query) => database.prepare(query)),
      )
    }
  } catch (error) {
    await instance.dispose()
    throw error
  }
  return {
    get url() {
      return instance.ready
    },
    restart: async () => {
      await instance.dispose()
      instance = create()
      await instance.ready
    },
    dispose: () => instance.dispose(),
    hosted: pool.hosted,
  }
}

export const faultProxy = async (initialTarget: URL) => {
  let target = initialTarget
  const drops = new Map([
    ["/api/execution/checkpoint", 0],
    ["/api/execution/complete", 0],
  ])
  const droppedBytes = new Map<string, number>()
  const rejections: Array<{ path: string; status: number; reason: string }> = []
  const timerRequests: Array<{
    path: string
    status: number
    execution: P.ExecutionRef | null
    background: boolean
  }> = []
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Uint8Array[] = []
      let bytes = 0
      for await (const input of request) {
        const chunk = await Effect.runPromise(
          Schema.decodeUnknownEffect(Schema.Uint8Array)(input),
        )
        bytes += chunk.length
        if (bytes > 1_048_576) throw new Error("Fixture HTTP body limit")
        chunks.push(chunk)
      }
      const headers = new Headers()
      for (let index = 0; index < request.rawHeaders.length; index += 2) {
        const name = request.rawHeaders[index]
        const value = request.rawHeaders[index + 1]
        if (
          name !== undefined &&
          value !== undefined &&
          name.toLowerCase() !== "host"
        ) {
          headers.append(name, value)
        }
      }
      const address = new URL(request.url ?? "/", target)
      const body = Buffer.concat(chunks).toString("utf8")
      const result = await fetch(address, {
        method: request.method ?? "GET",
        headers,
        ...(chunks.length === 0 ? {} : { body }),
      })
      const contents = await result.arrayBuffer()
      if (address.pathname.startsWith("/api/timers/")) {
        const execution = Schema.decodeUnknownOption(
          Schema.fromJsonString(P.ExecutionRef),
        )(headers.get("x-chad-execution"))
        timerRequests.push({
          path: address.pathname,
          status: result.status,
          execution: Option.isSome(execution) ? execution.value : null,
          background: headers.has("x-chad-timer-scope"),
        })
      }
      if (
        !result.ok &&
        (address.pathname.startsWith("/api/execution/") ||
          address.pathname.startsWith("/api/cron/"))
      ) {
        const parsed = Schema.decodeUnknownOption(
          Schema.fromJsonString(
            Schema.Struct({ error: Schema.Struct({ reason: Schema.String }) }),
          ),
        )(new TextDecoder().decode(contents))
        rejections.push({
          path: address.pathname,
          status: result.status,
          reason: Option.isSome(parsed)
            ? parsed.value.error.reason
            : "Unclassified",
        })
      }
      if (
        result.ok &&
        drops.get(address.pathname) === 0 &&
        (address.pathname !== "/api/execution/checkpoint" || bytes > 256 * 1024)
      ) {
        drops.set(address.pathname, 1)
        droppedBytes.set(address.pathname, bytes)
        response.destroy()
        return
      }
      const responseHeaders = new Headers(result.headers)
      for (const header of [
        "content-encoding",
        "content-length",
        "transfer-encoding",
        "connection",
      ])
        responseHeaders.delete(header)
      response.writeHead(result.status, Object.fromEntries(responseHeaders))
      response.end(Buffer.from(contents))
    })().catch(() => {
      response.destroy()
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject)
      resolve()
    })
  })
  const address = server.address()
  if (address === null || typeof address === "string") {
    server.close()
    throw new Error("Missing fixture HTTP address")
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    drops,
    droppedBytes,
    rejections,
    timerRequests,
    target: (value: URL) => {
      target = value
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) =>
          error === undefined ? resolve() : reject(error),
        )
        server.closeAllConnections()
      }),
  }
}
