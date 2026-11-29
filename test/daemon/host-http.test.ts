import { request, type IncomingHttpHeaders } from "node:http"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as NodePath from "@effect/platform-node/NodePath"
import {
  Clock,
  ConfigProvider,
  Context,
  Effect,
  FileSystem,
  Layer,
  Redacted,
  Schema,
  type Scope,
} from "effect"
import { TestClock } from "effect/testing"
import { expect, test } from "vitest"
import { server, start } from "../../dist/plugins/host-status/Http.js"
import {
  sampleIntervalMs,
  Status,
} from "../../dist/plugins/host-status/model.js"
import { HostReader } from "../../dist/plugins/host-status/reader.js"
import { HostResources } from "../../dist/plugins/host-status/resources.js"

const token = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG"
const headers = {
  host: "host.local",
  authorization: `Bearer ${token}`,
}
const memory = (available: number) =>
  `MemTotal: 1000 kB\nMemAvailable: ${available} kB\nSwapTotal: 200 kB\nSwapFree: 100 kB\n`

class HttpFixtureFailure extends Schema.TaggedError<HttpFixtureFailure>()(
  "HostHttpFixtureFailure",
  { cause: Schema.Defect() },
) {}

interface Reply {
  readonly status: number
  readonly headers: IncomingHttpHeaders
  readonly text: string
}

const send = (
  port: number,
  path = "/api/host",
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

interface Fixture {
  readonly port: number
  readonly procRoot: string
  readonly dataPath: string
  readonly clock: TestClock.TestClock
}

const fixture = <A, E>(
  run: (
    fixture: Fixture,
  ) => Effect.Effect<A, E, HostResources | FileSystem.FileSystem | Scope.Scope>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const clock = yield* TestClock.make()
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fs.makeTempDirectoryScoped({
          prefix: "chad-host-http-",
        })
        const procRoot = `${directory}/proc`
        const dataPath = `${directory}/data`
        yield* fs.makeDirectory(`${procRoot}/pressure`, { recursive: true })
        yield* fs.makeDirectory(dataPath)
        for (const [file, text] of Object.entries({
          meminfo: memory(500),
          stat: "cpu 100 0 100 800 0 0 0 0\ncpu0 1\ncpu1 1\n",
          loadavg: "1.00 1.00 1.00 1/10 1\n",
          vmstat: "pswpin 1\npswpout 2\n",
          "pressure/cpu": "some avg10=0.50 avg60=0.00 avg300=0.00 total=10\n",
          "pressure/memory":
            "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n",
          "pressure/io":
            "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n",
        })) {
          yield* fs.writeFileString(`${procRoot}/${file}`, text)
        }
        return yield* Effect.gen(function* () {
          const context = yield* Layer.build(
            HostResources.layer.pipe(
              Layer.provide(HostReader.layer),
              Layer.provide(
                ConfigProvider.layer(
                  ConfigProvider.fromUnknown({
                    procRoot,
                    dataPath,
                    sampling: false,
                  }),
                ),
              ),
            ),
          )
          const resources = Context.get(context, HostResources)
          return yield* Effect.gen(function* () {
            const address = yield* start({
              token: Redacted.make(token),
              allowedHosts: ["host.local"],
              allowedOrigins: ["https://host.example.invalid"],
              port: 0,
            })
            if (address._tag === "UnixPathAddress") {
              return yield* Effect.die(new Error("Expected loopback TCP"))
            }
            return yield* run({
              port: address.port,
              procRoot,
              dataPath,
              clock,
            })
          }).pipe(Effect.provideService(HostResources, resources))
        }).pipe(Effect.provideService(Clock.Clock, clock))
      }).pipe(
        Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
      ),
    ),
  )

test("private host HTTP rejects unauthorized access, hosts, origins, writes and oversized bodies without sampling", async () => {
  await fixture(({ port }) =>
    Effect.gen(function* () {
      const resources = yield* HostResources
      for (const path of ["/api/host", "/health"]) {
        expect(
          (yield* send(port, path, { headers: { host: "host.local" } })).status,
        ).toBe(401)
        expect(
          (yield* send(port, path, {
            headers: { ...headers, authorization: "Bearer incorrect" },
          })).status,
        ).toBe(401)
      }
      for (const extra of [
        { host: "attacker.invalid" },
        { origin: "https://attacker.invalid" },
        { origin: "null" },
      ]) {
        expect(
          (yield* send(port, "/api/host", {
            headers: { ...headers, ...extra },
          })).status,
        ).toBe(403)
      }
      const health = yield* send(port, "/health", {
        headers: { ...headers, origin: "https://host.example.invalid" },
      })
      expect(health.status).toBe(200)
      expect(health.text).toBe('{"ok":true}')
      expect(health.headers["cache-control"]).toBe("no-store")
      for (const method of ["POST", "PUT", "DELETE", "HEAD"]) {
        const rejected = yield* send(port, "/api/host", { method })
        expect(rejected.status).toBe(405)
        expect(rejected.headers["allow"]).toBe("GET")
      }
      const framings: ReadonlyArray<Readonly<Record<string, string>>> = [
        { "content-length": String(8 * 1024 + 1) },
        { "transfer-encoding": "chunked" },
      ]
      for (const framing of framings) {
        const oversized = yield* send(port, "/api/host", {
          headers: { ...headers, ...framing },
          body: "x".repeat(8 * 1024 + 1),
        })
        expect(oversized.status).toBe(413)
      }
      expect((yield* resources.status).historySamples).toBe(0)
      expect((yield* send(port, "/unknown")).status).toBe(404)
      yield* server.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({}),
        ),
      )
      const invalid = yield* server.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ http: { enabled: true } }),
        ),
        Effect.result,
      )
      expect(invalid._tag).toBe("Failure")
    }),
  )
})

test("HTTP and native host status share rate-limited real metric samples and preserve unavailable evidence", async () => {
  await fixture(({ port, procRoot, dataPath, clock }) =>
    Effect.gen(function* () {
      const resources = yield* HostResources
      const fs = yield* FileSystem.FileSystem
      yield* resources.sample
      const native = yield* resources.status
      expect(native).toMatchObject({
        freshness: "fresh",
        historySamples: 1,
        latest: {
          memory: { availableBytes: { _tag: "Available", value: 512000 } },
          cpu: { onlineCpus: { _tag: "Available", value: 2 } },
          dataVolume: { totalBytes: { _tag: "Available" } },
        },
      })
      yield* fs.writeFileString(`${procRoot}/meminfo`, memory(100))
      const cached = yield* send(port)
      expect(cached.status).toBe(200)
      expect(cached.headers["cache-control"]).toBe("no-store")
      expect(
        yield* Schema.decodeEffect(Schema.fromJsonString(Status))(cached.text),
      ).toEqual(native)
      yield* clock.adjust(sampleIntervalMs)
      const refreshed = yield* send(port)
      const status = yield* Schema.decodeEffect(Schema.fromJsonString(Status))(
        refreshed.text,
      )
      expect(status).toEqual(yield* resources.status)
      expect(status).toMatchObject({
        historySamples: 2,
        latest: {
          memory: { availableBytes: { _tag: "Available", value: 102400 } },
        },
      })
      yield* fs.remove(procRoot, { recursive: true })
      yield* fs.remove(dataPath, { recursive: true })
      yield* clock.adjust(sampleIntervalMs)
      const absent = yield* send(port)
      expect(absent.status).toBe(200)
      const unavailable = yield* Schema.decodeEffect(
        Schema.fromJsonString(Status),
      )(absent.text)
      expect(unavailable).toEqual(yield* resources.status)
      expect(unavailable).toMatchObject({
        freshness: "unavailable",
        overall: "unknown",
        historySamples: 3,
        latest: {
          memory: { totalBytes: { _tag: "Unavailable", reason: "missing" } },
          cpu: { onlineCpus: { _tag: "Unavailable", reason: "missing" } },
          dataVolume: {
            totalBytes: { _tag: "Unavailable", reason: "missing" },
          },
        },
      })
    }),
  )
})
