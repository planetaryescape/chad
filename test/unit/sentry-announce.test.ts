import { expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { ChatError, ChatTest } from "effect/chat"
import { TestClock } from "effect/testing"
import { KeyValueStore } from "effect/persistence"
import { makeAdmission } from "../../src/plugins/sentry-alerts/Admission.ts"
import {
  deliveryIdentity,
  issueFingerprint,
} from "../../src/plugins/sentry-alerts/Alert.ts"
import { announcing } from "../../src/plugins/sentry-alerts/Announce.ts"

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
}

it.effect(
  "posts a newly saved alert once with its link, stays silent for a repeat and tries again after the chat fails",
  () =>
    Effect.gen(function* () {
      const chat = yield* ChatTest.ChatTest
      const thread = yield* chat.makeThread("channel")
      const store = yield* KeyValueStore.KeyValueStore
      const admission = yield* announcing(yield* makeAdmission(store), thread)
      yield* chat.failNext("post", new ChatError.Forbidden({ detail: "down" }))

      const title = "@everyone `boom`\n failed"
      expect((yield* admission.admit(alert, title)).status).toBe("accepted")
      yield* TestClock.adjust("5 seconds")
      expect((yield* admission.admit(alert, title)).status).toBe("duplicate")
      yield* TestClock.adjust("5 seconds")

      const posts = (yield* chat.calls).filter((call) => call.op === "post")
      expect(posts.map((call) => call.outcome)).toEqual(["Forbidden", "ok"])
      expect(posts[1]?.markdown).toBe(
        "🔴 **web**: error in production\n`@everyone boom failed`\n[Open in Sentry](<https://example.sentry.io/issues/456/>)",
      )
      expect(yield* admission.read).toHaveLength(1)
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ChatTest.layer({ platform: "local" }),
          KeyValueStore.layerMemory,
        ),
      ),
    ),
)
