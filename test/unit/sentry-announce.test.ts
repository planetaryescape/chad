import { expect, it } from "@effect/vitest"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Effect, Layer, Queue, Ref } from "effect"
import { ChatThread } from "effect/chat"
import { KeyValueStore } from "effect/persistence"
import * as Plugin from "../../src/Plugin.ts"
import { makeAdmission } from "../../src/plugins/sentry-alerts/Admission.ts"
import {
  type Alert,
  deliveryIdentity,
  issueFingerprint,
} from "../../src/plugins/sentry-alerts/Alert.ts"
import {
  announcement,
  announcing,
} from "../../src/plugins/sentry-alerts/Announce.ts"

const evidence = {
  organization: "example",
  projectId: "123",
  project: "web",
  issueId: "456",
  eventId: "0123456789abcdef0123456789abcdef",
  observedAt: 1_800_000_000_000,
}
const alert = {
  source: "sentry",
  state: "firing",
  deliveryId: deliveryIdentity(evidence),
  fingerprint: issueFingerprint(evidence),
  ...evidence,
  level: "error",
  environment: "production",
} satisfies Alert

const thread = ChatThread.make("discord", "123")
const prepare = (value: Parameters<typeof announcement>[0]) => ({
  thread,
  text: announcement(value),
})
const sqlStore = KeyValueStore.layerSql({ table: "sentry_receipts" }).pipe(
  Layer.provide(SqliteClient.layer({ filename: ":memory:" })),
)

it.effect(
  "recovers acceptance before enqueue without investigations, preserves safe payloads and retries duplicate admission after unavailable handoff",
  () =>
    Effect.gen(function* () {
      const store = yield* KeyValueStore.KeyValueStore
      const first = yield* makeAdmission(store, prepare)
      const title = "private @everyone `boom`\n failed"
      expect((yield* first.admit(alert, title)).status).toBe("accepted")
      expect(yield* first.pendingAnnouncements).toEqual([
        { eventId: alert.deliveryId, ...prepare(alert) },
      ])
      expect(yield* store.get("sentry/alerts/v2")).not.toContain("private")

      const attempts = yield* Queue.unbounded<void>()
      const unavailable = yield* Ref.make(true)
      const events = new Map<
        string,
        Parameters<Plugin.Announcements["Service"]["publish"]>[0]
      >()
      const reopened = yield* announcing(yield* makeAdmission(store)).pipe(
        Effect.provideService(Plugin.Announcements, {
          publish: Effect.fnUntraced(function* (event) {
            yield* Queue.offer(attempts, undefined)
            if (yield* Ref.getAndSet(unavailable, false)) {
              return yield* new Plugin.AnnouncementError({
                reason: "Unavailable",
              })
            }
            events.set(event.eventId, event)
          }),
        }),
      )
      // Activation recovery does not require a new webhook or an investigation dispatcher.
      yield* reopened.announcePending
      yield* Queue.take(attempts)
      expect(events.size).toBe(0)
      expect(yield* reopened.pendingAnnouncements).toHaveLength(1)

      expect((yield* reopened.admit(alert, title)).status).toBe("duplicate")
      yield* Queue.take(attempts)
      yield* reopened.announcePending
      expect([...events.values()]).toEqual([
        {
          eventId: alert.deliveryId,
          thread,
          text: "🔴 **web**: error in production\n[Open in Sentry](<https://example.sentry.io/issues/456/>)",
        },
      ])
      expect(yield* reopened.pendingAnnouncements).toEqual([])
      expect(yield* reopened.pending).toEqual([alert])
      expect(yield* store.get("sentry/alerts/v2")).not.toContain("private")
    }).pipe(Effect.provide(sqlStore)),
)

it.effect(
  "reuses one immutable event when enqueue succeeds but the checkpoint or enqueue acknowledgement is lost",
  () =>
    Effect.gen(function* () {
      const store = yield* KeyValueStore.KeyValueStore
      const failCheckpoint = yield* Ref.make(false)
      const unreliable = {
        get: store.get,
        set: Effect.fnUntraced(function* (
          key: string,
          value: string | Uint8Array,
        ) {
          if (yield* Ref.getAndSet(failCheckpoint, false)) {
            return yield* new KeyValueStore.KeyValueStoreError({
              method: "set",
              message: "checkpoint unavailable",
            })
          }
          yield* store.set(key, value)
        }),
      }
      const first = yield* makeAdmission(unreliable, prepare)
      yield* first.admit(alert, "private transient title")
      // Scheduling the accepted investigation must not erase announcement intent.
      yield* first.markScheduled(alert.deliveryId)
      const events = new Map<
        string,
        Parameters<Plugin.Announcements["Service"]["publish"]>[0]
      >()
      const attempts: Array<
        Parameters<Plugin.Announcements["Service"]["publish"]>[0]
      > = []
      const loseAcknowledgement = yield* Ref.make(false)
      const publisher = Plugin.Announcements.of({
        publish: Effect.fnUntraced(function* (event) {
          const existing = events.get(event.eventId)
          if (existing !== undefined) expect(event).toEqual(existing)
          events.set(event.eventId, event)
          attempts.push(event)
          if (yield* Ref.getAndSet(loseAcknowledgement, false)) {
            return yield* new Plugin.AnnouncementError({
              reason: "Unavailable",
            })
          }
        }),
      })
      const running = yield* announcing(first).pipe(
        Effect.provideService(Plugin.Announcements, publisher),
      )
      yield* Ref.set(failCheckpoint, true)
      yield* running.announcePending
      expect(events.size).toBe(1)
      expect(yield* first.pendingAnnouncements).toHaveLength(1)

      // Changed configuration cannot change a previously accepted event's destination or text.
      const reopened = yield* announcing(
        yield* makeAdmission(store, () => ({
          thread: ChatThread.make("discord", "999"),
          text: "changed configuration",
        })),
      ).pipe(Effect.provideService(Plugin.Announcements, publisher))
      yield* Ref.set(loseAcknowledgement, true)
      yield* reopened.announcePending
      expect(yield* reopened.pendingAnnouncements).toHaveLength(1)
      yield* reopened.announcePending
      yield* reopened.announcePending
      expect(attempts).toEqual(
        Array(3).fill({ eventId: alert.deliveryId, ...prepare(alert) }),
      )
      expect(events.size).toBe(1)
      expect(yield* reopened.pendingAnnouncements).toEqual([])
      expect((yield* reopened.list({})).alerts[0]?.dispatch).toBe("scheduled")
      expect(yield* store.get("sentry/alerts/v2")).not.toContain("private")
    }).pipe(Effect.provide(sqlStore)),
)
