import { createHmac } from "node:crypto"
import { request, type IncomingHttpHeaders } from "node:http"
import {
  Clock,
  ConfigProvider,
  DateTime,
  Effect,
  Redacted,
  Ref,
  Schedule,
  Schema,
} from "effect"
import { KeyValueStore } from "effect/persistence"
import { expect, test } from "vitest"
import {
  Admission,
  makeAdmission,
  Page,
} from "../../dist/plugins/sentry-alerts/Admission.js"
import { server, start } from "../../dist/plugins/sentry-alerts/Http.js"
import { maxBodyBytes } from "../../dist/plugins/sentry-alerts/Webhook.js"

const secret = "synthetic-sentry-http-signing-secret"
const token = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG"
const webhook = {
  organization: "example",
  projects: [{ id: "123", slug: "web" }],
  signingSecret: Redacted.make(secret),
}

class HttpFixtureFailure extends Schema.TaggedError<HttpFixtureFailure>()(
  "SentryHttpFixtureFailure",
  {},
) {}

interface Reply {
  readonly status: number
  readonly headers: IncomingHttpHeaders
  readonly text: string
}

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
            headers: { host: "sentry.local", ...options.headers },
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
    catch: () => new HttpFixtureFailure({}),
  })

const payload = (observedAt: number, changes: Record<string, unknown> = {}) =>
  JSON.stringify({
    action: "triggered",
    installation: { uuid: "6fc02a5a-c55c-426d-b5fc-e6414bcf7473" },
    data: {
      event: {
        project: 123,
        issue_id: "456",
        event_id: "0123456789abcdef0123456789abcdef",
        datetime: DateTime.formatIso(DateTime.makeUnsafe(observedAt)),
        level: "error",
        tags: [["environment", "production"]],
        web_url: "https://example.sentry.io/issues/456/",
        ...changes,
      },
    },
  })

test("signed HTTP admission and private metadata share one store, reject unsafe requests, and never acknowledge failed persistence", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* KeyValueStore.KeyValueStore
        const failWrites = yield* Ref.make(false)
        const admission = yield* makeAdmission({
          get: store.get,
          set: Effect.fnUntraced(function* (
            key: string,
            value: string | Uint8Array,
          ) {
            if (yield* Ref.get(failWrites)) {
              return yield* new KeyValueStore.KeyValueStoreError({
                method: "set",
                message: `private adapter failure ${secret}`,
              })
            }
            yield* store.set(key, value)
          }),
        })
        const address = yield* start({
          webhook,
          allowedHosts: ["sentry.local"],
          allowedOrigins: ["https://dashboard.example.invalid"],
          apiToken: Redacted.make(token),
          port: 0,
        }).pipe(Effect.provideService(Admission, admission))
        if (address._tag === "UnixPathAddress") {
          return yield* Effect.die(new Error("Expected loopback TCP"))
        }
        const port = address.port
        const now = yield* Clock.currentTimeMillis
        const post = (
          body: string,
          headers: Readonly<Record<string, string>> = {},
          targetPort = port,
        ) =>
          send(targetPort, "/alerts/sentry", {
            method: "POST",
            body,
            headers: {
              "sentry-hook-signature": createHmac("sha256", secret)
                .update(body)
                .digest("hex"),
              "sentry-hook-timestamp": String(Math.floor(now / 1000)),
              "sentry-hook-resource": "event_alert",
              ...headers,
            },
          })

        expect((yield* send(port, "/alerts/sentry")).status).toBe(405)
        expect((yield* send(port, "/webhooks/sentry")).status).toBe(404)
        expect((yield* send(port, "/api/sentry")).status).toBe(401)
        expect(
          (yield* send(port, "/api/sentry", {
            headers: { authorization: `Bearer ${secret}` },
          })).status,
        ).toBe(401)
        const rejectedHeaders: ReadonlyArray<Readonly<Record<string, string>>> =
          [
            { host: "attacker.invalid" },
            { origin: "https://attacker.invalid" },
            { origin: "null" },
          ]
        for (const headers of rejectedHeaders) {
          expect((yield* post(payload(now), headers)).status).toBe(403)
        }
        expect(
          (yield* post(payload(now), {
            "sentry-hook-signature": "0".repeat(64),
          })).status,
        ).toBe(401)
        expect(
          (yield* post(payload(now), {
            "sentry-hook-timestamp": String(Math.floor(now / 1000) - 301),
          })).status,
        ).toBe(400)
        expect((yield* post(payload(now, { project: 999 }))).status).toBe(403)
        expect(
          (yield* post(
            payload(now, { web_url: "https://other.sentry.io/issues/456/" }),
          )).status,
        ).toBe(403)
        expect((yield* post("{")).status).toBe(400)
        expect((yield* post(" ".repeat(maxBodyBytes + 1))).status).toBe(413)
        expect(yield* admission.read).toEqual([])

        const accepted = yield* post(payload(now))
        expect(accepted.status).toBe(202)
        expect(JSON.parse(accepted.text)).toEqual({ admission: "accepted" })
        expect(JSON.parse((yield* post(payload(now))).text)).toEqual({
          admission: "duplicate",
        })
        expect((yield* post(payload(now, { level: "warning" }))).status).toBe(
          409,
        )
        const saved = yield* admission.read
        expect(saved).toHaveLength(1)
        const first = saved[0]
        if (first === undefined) {
          return yield* Effect.die(new Error("Expected admitted alert"))
        }
        expect(yield* admission.pending).toEqual(saved)
        const readHeaders = { authorization: `Bearer ${token}` }
        const listed = yield* send(port, "/api/sentry?limit=1", {
          headers: {
            ...readHeaders,
            origin: "https://dashboard.example.invalid",
          },
        })
        expect(listed.status).toBe(200)
        expect(listed.headers["access-control-allow-origin"]).toBe(
          "https://dashboard.example.invalid",
        )
        const page = yield* Schema.decodeEffect(Schema.fromJsonString(Page))(
          listed.text,
        )
        expect(page).toEqual(yield* admission.list({ limit: 1 }))
        expect(page.alerts[0]?.dispatch).toBe("pending")
        yield* admission.markScheduled(first.deliveryId)
        const scheduled = yield* send(port, "/api/sentry", {
          headers: readHeaders,
        })
        expect(
          (yield* Schema.decodeEffect(Schema.fromJsonString(Page))(
            scheduled.text,
          )).alerts[0]?.dispatch,
        ).toBe("scheduled")
        expect(
          (yield* send(port, "/api/sentry?limit=101", {
            headers: readHeaders,
          })).status,
        ).toBe(400)
        yield* Ref.set(failWrites, true)
        const unsaved = yield* post(
          payload(now - 1000, {
            event_id: "abcdef0123456789abcdef0123456789",
          }),
        )
        expect(unsaved.status).toBe(503)
        expect(unsaved.headers["retry-after"]).toBe("1")
        expect(unsaved.text).not.toContain(secret)
        expect(yield* admission.read).toEqual(saved)
        yield* Ref.set(failWrites, false)
        expect(
          (yield* post(
            payload(now - 1000, {
              event_id: "abcdef0123456789abcdef0123456789",
            }),
          )).status,
        ).toBe(202)
        expect((yield* admission.read).length).toBe(2)
        const firstPage = yield* admission.list({ limit: 1 })
        expect(firstPage.alerts[0]?.observedAt).toBe(now)
        expect(firstPage.next).not.toBeNull()
        const nextPage = yield* send(
          port,
          `/api/sentry?limit=1&after=${firstPage.next}`,
          { headers: readHeaders },
        )
        const continuation = yield* Schema.decodeEffect(
          Schema.fromJsonString(Page),
        )(nextPage.text)
        expect(continuation.next).toBeNull()
        expect([...firstPage.alerts, ...continuation.alerts]).toEqual(
          (yield* admission.list({ limit: 100 })).alerts,
        )
        const organizationAddress = yield* start({
          webhook: { ...webhook, projectScope: "organization" },
          allowedHosts: ["sentry.local"],
          port: 0,
        }).pipe(Effect.provideService(Admission, admission))
        if (organizationAddress._tag === "UnixPathAddress") {
          return yield* Effect.die(new Error("Expected loopback TCP"))
        }
        const organizationPort = organizationAddress.port
        const eventUrl = (organization: string, project: string) =>
          `https://sentry.io/api/0/projects/${organization}/${project}/events/0123456789abcdef0123456789abcdef/`
        const discovered = payload(now, {
          project: 999,
          url: eventUrl("example", "pi"),
        })
        expect((yield* post(discovered)).status).toBe(403)
        expect(
          (yield* post(
            discovered,
            {
              "sentry-hook-signature": "0".repeat(64),
            },
            organizationPort,
          )).status,
        ).toBe(401)
        const discoveredResponse = yield* post(discovered, {}, organizationPort)
        expect(discoveredResponse.status).toBe(202)
        expect(JSON.parse(discoveredResponse.text)).toEqual({
          admission: "accepted",
        })
        for (const changes of [
          { project: 999, url: eventUrl("other", "pi") },
          {
            project: 999,
            url: eventUrl("example", "pi"),
            web_url: "https://other.sentry.io/issues/456/",
          },
          { project: 123, url: eventUrl("example", "pi") },
          { project: 999, url: eventUrl("example", "web") },
        ]) {
          expect(
            (yield* post(payload(now, changes), {}, organizationPort)).status,
          ).toBe(403)
        }
        const emptyRegistryAddress = yield* start({
          webhook: {
            ...webhook,
            projectScope: "organization",
            projects: [],
          },
          allowedHosts: ["sentry.local"],
          port: 0,
        }).pipe(Effect.provideService(Admission, admission))
        if (emptyRegistryAddress._tag === "UnixPathAddress") {
          return yield* Effect.die(new Error("Expected loopback TCP"))
        }
        expect(
          (yield* post(discovered, {}, emptyRegistryAddress.port)).status,
        ).toBe(202)
        expect(
          (yield* admission.read).find((alert) => alert.projectId === "999"),
        ).toMatchObject({ organization: "example", project: "pi" })
      }).pipe(Effect.provide(KeyValueStore.layerMemory)),
    ),
  )
})

test("the listener is off without credentials and optional metadata stays unavailable without its separate token", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* KeyValueStore.KeyValueStore
        const admission = yield* makeAdmission(store)
        const disabled = server.pipe(
          Effect.provideService(Admission, admission),
        )
        yield* disabled.pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({}),
          ),
        )
        const enabled = disabled.pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({
              http: { enabled: true, allowedHosts: ["sentry.local"], port: 0 },
            }),
          ),
        )
        expect((yield* enabled.pipe(Effect.flip))._tag).toBe(
          "SentryHttpUnavailable",
        )
        const publicBinding = start({
          webhook,
          host: "0.0.0.0",
          allowedHosts: ["sentry.local"],
          port: 0,
        }).pipe(Effect.provideService(Admission, admission))
        expect(yield* publicBinding.pipe(Effect.flip)).toMatchObject({
          _tag: "SentryHttpUnavailable",
          reason: "invalid_configuration",
        })
        const address = yield* start({
          webhook,
          allowedHosts: ["sentry.local"],
          port: 0,
        }).pipe(Effect.provideService(Admission, admission))
        if (address._tag === "UnixPathAddress") {
          return yield* Effect.die(new Error("Expected loopback TCP"))
        }
        expect(
          (yield* send(address.port, "/api/sentry", {
            headers: { authorization: `Bearer ${token}` },
          })).status,
        ).toBe(404)
        expect(yield* admission.pending).toEqual([])
      }).pipe(Effect.provide(KeyValueStore.layerMemory)),
    ),
  )
})

test("a save slower than Sentry's patience is acknowledged as pending and still stored, even when its first write fails", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* KeyValueStore.KeyValueStore
        const failNext = yield* Ref.make(true)
        const admission = yield* makeAdmission({
          get: store.get,
          set: Effect.fnUntraced(function* (
            key: string,
            value: string | Uint8Array,
          ) {
            yield* Effect.sleep("900 millis")
            if (yield* Ref.getAndSet(failNext, false)) {
              return yield* new KeyValueStore.KeyValueStoreError({
                method: "set",
                message: "slow adapter failure",
              })
            }
            yield* store.set(key, value)
          }),
        })
        const address = yield* start({
          webhook,
          allowedHosts: ["sentry.local"],
          port: 0,
        }).pipe(Effect.provideService(Admission, admission))
        if (address._tag === "UnixPathAddress") {
          return yield* Effect.die(new Error("Expected loopback TCP"))
        }
        const now = yield* Clock.currentTimeMillis
        const body = payload(now)
        const reply = yield* send(address.port, "/alerts/sentry", {
          method: "POST",
          body,
          headers: {
            "sentry-hook-signature": createHmac("sha256", secret)
              .update(body)
              .digest("hex"),
            "sentry-hook-timestamp": String(Math.floor(now / 1000)),
            "sentry-hook-resource": "event_alert",
          },
        })
        expect(reply.status).toBe(202)
        expect(JSON.parse(reply.text)).toEqual({ admission: "pending" })
        const saved = yield* admission.read.pipe(
          Effect.repeat({
            until: (alerts) => alerts.length > 0,
            schedule: Schedule.spaced("50 millis"),
          }),
        )
        expect(saved).toMatchObject([{ issueId: "456" }])
      }).pipe(Effect.provide(KeyValueStore.layerMemory)),
    ),
  )
})
