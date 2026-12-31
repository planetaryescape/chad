import { createHmac } from "node:crypto"
import { expect, it } from "@effect/vitest"
import { Effect, Redacted, Ref } from "effect"
import { KeyValueStore } from "effect/persistence"
import { makeAdmission } from "../../src/plugins/sentry-alerts/Admission.ts"
import {
  makeWebhookParser,
  maxBodyBytes,
} from "../../src/plugins/sentry-alerts/Webhook.ts"

const secret = "synthetic-sentry-signing-secret"
const now = 1_800_000_000_000
const settings = {
  organization: "example",
  projects: [{ id: "123", slug: "web" }],
  signingSecret: Redacted.make(secret),
}
const event = {
  project: 123,
  issue_id: "456",
  event_id: "0123456789abcdef0123456789abcdef",
  datetime: "2027-01-15T08:00:00.000Z",
  level: "error",
  environment: "production",
  tags: [["environment", "production"]],
  web_url: "https://example.sentry.io/issues/456/?project=123",
}

const payload = (changes: Record<string, unknown> = {}, action = "triggered") =>
  new TextEncoder().encode(
    JSON.stringify({
      action,
      installation: { uuid: "6fc02a5a-c55c-426d-b5fc-e6414bcf7473" },
      data: { event: { ...event, ...changes } },
    }),
  )

const request = (body = payload(), headers: Record<string, string> = {}) => ({
  body,
  headers: {
    "sentry-hook-signature": createHmac("sha256", secret)
      .update(body)
      .digest("hex"),
    "sentry-hook-timestamp": String(now / 1000),
    "sentry-hook-resource": "event_alert",
    ...headers,
  },
})

const alertParser = makeWebhookParser(settings).pipe(
  Effect.map(
    (parse) =>
      (...input: Parameters<typeof parse>) =>
        parse(...input).pipe(Effect.map((parsed) => parsed.alert)),
  ),
)

it.effect(
  "authenticates exact bytes and constrains freshness, resource, organization and project before exposing alert evidence",
  () =>
    Effect.gen(function* () {
      const parse = yield* alertParser
      const alert = yield* parse(request(), now)
      expect(alert).toMatchObject({
        organization: "example",
        project: "web",
        projectId: "123",
        issueId: "456",
        environment: "production",
      })
      for (const issue of [
        "https://example.sentry.io/issues/456/",
        "https://sentry.io/organizations/example/issues/456/",
      ]) {
        const linked = yield* parse(
          request(payload({ web_url: `${issue}events/${event.event_id}/` })),
          now,
        )
        expect(linked).toEqual(alert)
      }
      const replay = yield* parse(
        request(payload(), {
          "sentry-hook-timestamp": String(now / 1000 + 1),
        }),
        now,
      )
      expect(replay.deliveryId).toBe(alert.deliveryId)
      const next = yield* parse(
        request(payload({ event_id: "abcdef0123456789abcdef0123456789" })),
        now,
      )
      expect(next.deliveryId).not.toBe(alert.deliveryId)
      expect(next.fingerprint).toBe(alert.fingerprint)

      const signed = request()
      const rejected = [
        {
          input: {
            ...signed,
            body: new Uint8Array([...signed.body, 0x20]),
          },
          at: now,
          reason: "unauthorized",
        },
        {
          input: request(payload(), {
            "sentry-hook-signature": "0".repeat(64),
          }),
          at: now,
          reason: "unauthorized",
        },
        {
          input: request(),
          at: now + 300_001,
          reason: "stale",
        },
        {
          input: request(),
          at: now - 300_001,
          reason: "stale",
        },
        {
          input: request(payload({ project: 999 })),
          at: now,
          reason: "forbidden",
        },
        {
          input: request(
            payload({
              web_url:
                "https://example.sentry.io/issues/456/events/abcdef0123456789abcdef0123456789/",
            }),
          ),
          at: now,
          reason: "forbidden",
        },
        {
          input: request(
            payload({ web_url: "https://other.sentry.io/issues/456/" }),
          ),
          at: now,
          reason: "forbidden",
        },
        {
          input: request(payload(), { "sentry-hook-resource": "issue" }),
          at: now,
          reason: "unsupported",
        },
        {
          input: request(payload({}, "resolved")),
          at: now,
          reason: "unsupported",
        },
        {
          input: request(new TextEncoder().encode("{")),
          at: now,
          reason: "invalid_payload",
        },
        {
          input: request(payload({ tags: [["environment", "preview"]] })),
          at: now,
          reason: "invalid_payload",
        },
        {
          input: request(new Uint8Array(maxBodyBytes + 1)),
          at: now,
          reason: "body_too_large",
        },
      ]
      for (const rejectedRequest of rejected) {
        const failure = yield* parse(
          rejectedRequest.input,
          rejectedRequest.at,
        ).pipe(Effect.flip)
        expect(failure.reason).toBe(rejectedRequest.reason)
        expect(JSON.stringify(failure)).not.toContain(secret)
      }
    }),
)

it.effect(
  "serializes concurrent admission, preserves deduplication on reconstruction and rejects conflicting event content",
  () =>
    Effect.gen(function* () {
      const store = yield* KeyValueStore.KeyValueStore
      const admission = yield* makeAdmission({
        get: Effect.fnUntraced(function* (key: string) {
          const value = yield* store.get(key)
          yield* Effect.yieldNow
          return value
        }),
        set: store.set,
      })
      const parse = yield* alertParser
      const alert = yield* parse(request(), now)
      const results = yield* Effect.all(
        [admission.admit(alert), admission.admit(alert)],
        { concurrency: 2 },
      )
      expect(results.map((result) => result.status).sort()).toEqual([
        "accepted",
        "duplicate",
      ])
      expect(yield* admission.read).toEqual([alert])

      const reopened = yield* makeAdmission(store, () => ({
        thread: { platform: "discord", id: "123" },
        text: "New configuration must not replay historical receipts",
      }))
      expect((yield* reopened.admit(alert)).status).toBe("duplicate")
      expect(yield* reopened.pendingAnnouncements).toEqual([])
      const conflict = yield* parse(request(payload({ level: "warning" })), now)
      expect(conflict.deliveryId).toBe(alert.deliveryId)
      expect((yield* reopened.admit(conflict).pipe(Effect.flip))._tag).toBe(
        "SentryDeliveryConflict",
      )
      expect(yield* reopened.read).toEqual([alert])
    }).pipe(Effect.provide(KeyValueStore.layerMemory)),
)

it.effect(
  "does not acknowledge or remember an admission whose KV write fails",
  () =>
    Effect.gen(function* () {
      const store = yield* KeyValueStore.KeyValueStore
      const failNext = yield* Ref.make(true)
      const admission = yield* makeAdmission({
        get: store.get,
        set: Effect.fnUntraced(function* (
          key: string,
          value: string | Uint8Array,
        ) {
          if (yield* Ref.getAndSet(failNext, false)) {
            return yield* new KeyValueStore.KeyValueStoreError({
              method: "set",
              message: `private adapter failure ${secret}`,
            })
          }
          yield* store.set(key, value)
        }),
      })
      const parse = yield* alertParser
      const alert = yield* parse(request(), now)
      const failure = yield* admission.admit(alert).pipe(Effect.flip)
      expect(failure).toMatchObject({
        _tag: "SentryAdmissionUnavailable",
        reason: "storage_failure",
      })
      expect(JSON.stringify(failure)).not.toContain(secret)
      expect(yield* admission.read).toEqual([])
      expect((yield* admission.admit(alert)).status).toBe("accepted")
      expect(yield* admission.read).toEqual([alert])
    }).pipe(Effect.provide(KeyValueStore.layerMemory)),
)
