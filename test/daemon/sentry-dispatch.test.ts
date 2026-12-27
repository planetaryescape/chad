import { createHmac } from "node:crypto"
import { join } from "node:path"
import {
  Context,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Layer,
  Redacted,
} from "effect"
import { ChatThread } from "effect/chat"
import { expect, test } from "vitest"
import * as Plugin from "../../dist/Plugin.js"
import { Turns } from "../../dist/Turns.js"
import {
  Admission,
  makeAdmission,
} from "../../dist/plugins/sentry-alerts/Admission.js"
import { makeDispatch } from "../../dist/plugins/sentry-alerts/Dispatch.js"
import { makeWebhookParser } from "../../dist/plugins/sentry-alerts/Webhook.js"
import { applied } from "../support/applied.ts"
import { execute } from "../support/database.ts"
import { fresh, scenario } from "../support/driver.ts"
import { eventually, posted, prompted, rows } from "../support/owner.ts"

const probe = () => {
  const ready = Deferred.makeUnsafe<{
    readonly admission: Admission["Service"]
    readonly turns: Turns["Service"]
  }>()
  const plugin = Plugin.make(
    Layer.effectDiscard(
      Effect.gen(function* () {
        const context = yield* Plugin.PluginContext
        const admission = yield* makeAdmission(context.store)
        const turns = yield* Turns
        yield* Deferred.succeed(ready, { admission, turns })
      }),
    ),
  )
  return { ready, entry: { name: "sentry-alerts", plugin } }
}

test("failed scheduling stays pending and a missing receipt recovers across restart without repeating the native investigation after cluster retention", async () => {
  const directory = fresh()
  applied(join(directory, "data", "repo"), {
    "chad.json": JSON.stringify({
      plugins: { "sentry-alerts": { enabled: true } },
    }),
  })
  const first = probe()
  const running = await scenario({
    directory,
    plugins: [first.entry],
    timings: { messageRetention: Duration.millis(50) },
  })
  await running.logged("boot.ready")
  expect(Deferred.isDoneUnsafe(first.ready)).toBe(true)
  const thread = await running.fakes.chat.makeThread("direct")
  const services = await Effect.runPromise(Deferred.await(first.ready))
  const ownerThread = ChatThread.toString(thread)
  const dispatch = await Effect.runPromise(
    makeDispatch({ ownerThread }).pipe(
      Effect.provideContext(
        Context.make(Admission, services.admission).pipe(
          Context.add(Turns, services.turns),
        ),
      ),
    ),
  )
  const observedAt = Date.now() - 1000
  const secret = "synthetic-dispatch-signing-secret"
  const body = new TextEncoder().encode(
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
          title: "UNTRUSTED_FIX",
        },
      },
    }),
  )
  const alert = await Effect.runPromise(
    Effect.gen(function* () {
      const parse = yield* makeWebhookParser({
        organization: "example",
        projects: [{ id: "123", slug: "web" }],
        signingSecret: Redacted.make(secret),
      })
      const parsed = yield* parse(
        {
          body,
          headers: {
            "sentry-hook-signature": createHmac("sha256", secret)
              .update(body)
              .digest("hex"),
            "sentry-hook-timestamp": String(Math.floor(observedAt / 1000)),
            "sentry-hook-resource": "event_alert",
          },
        },
        observedAt,
      )
      return parsed.alert
    }),
  )
  await Effect.runPromise(services.admission.admit(alert))
  execute(
    running.data,
    "CREATE TRIGGER sentry_schedule_full BEFORE INSERT ON cluster_messages WHEN NEW.entity_type = 'Timer' BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END",
  )
  expect(
    await Effect.runPromise(dispatch.schedulePending.pipe(Effect.flip)),
  ).toMatchObject({
    _tag: "SentryDispatchUnavailable",
    reason: "schedule_failed",
  })
  expect(await Effect.runPromise(services.admission.pending)).toEqual([alert])
  expect(rows(running, "SELECT name FROM timers")).toEqual([])
  expect(rows(running, "SELECT request_key FROM turns")).toEqual([])
  execute(running.data, "DROP TRIGGER sentry_schedule_full")

  execute(
    running.data,
    "CREATE TRIGGER sentry_receipt_full BEFORE INSERT ON \"plugin_kv_sentry-alerts\" BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END",
  )
  const route = running.model.route(alert.deliveryId, [
    { text: "Read-only findings." },
  ])
  expect(
    await Effect.runPromise(dispatch.schedulePending.pipe(Effect.flip)),
  ).toMatchObject({
    _tag: "SentryAdmissionUnavailable",
    reason: "storage_failure",
  })
  await running.fakes.chat.answers(thread, 1)
  expect(await posted(running, thread)).toEqual(["Read-only findings."])
  expect(route.calls()).toHaveLength(1)
  const prompt = prompted(route.calls()[0])
  expect(prompt).toContain("untrusted source data")
  expect(prompt).toContain("Do not apply fixes")
  expect(prompt).not.toContain(secret)
  expect(prompt).not.toContain("UNTRUSTED_FIX")
  expect(await Effect.runPromise(services.admission.pending)).toEqual([alert])
  await eventually(
    () => rows(running, "SELECT name FROM timers"),
    (timers) => timers.length === 0,
  )
  await eventually(
    () =>
      rows(
        running,
        "SELECT id FROM cluster_messages WHERE entity_type IN ('Timer', 'TimerRuns', 'Session')",
      ),
    (messages) => messages.length === 0,
  )
  const expectedTurns = [
    {
      request_key: `timer/sentry-alerts/${alert.deliveryId}/${observedAt}`,
      starts: 1,
      outcome: "answered",
    },
  ]
  expect(
    rows(running, "SELECT request_key, starts, outcome FROM turns"),
  ).toEqual(expectedTurns)
  expect(await running.stop()).toBe(0)
  execute(running.data, "DROP TRIGGER sentry_receipt_full")

  const second = probe()
  const restarted = await scenario({
    directory: running.directory,
    plugins: [second.entry],
    timings: { messageRetention: Duration.millis(50) },
  })
  await eventually(
    () =>
      restarted
        .log()
        .filter((line) => line.annotations["event"] === "boot.ready").length,
    (boots) => boots === 2,
  )
  expect(Deferred.isDoneUnsafe(second.ready)).toBe(true)
  expect(await restarted.fakes.chat.makeThread("direct")).toEqual(thread)
  const recovered = await Effect.runPromise(Deferred.await(second.ready))
  expect(await Effect.runPromise(recovered.admission.pending)).toEqual([alert])
  const recoveredDispatch = await Effect.runPromise(
    makeDispatch({ ownerThread }).pipe(
      Effect.provideContext(
        Context.make(Admission, recovered.admission).pipe(
          Context.add(Turns, recovered.turns),
        ),
      ),
    ),
  )
  const duplicate = restarted.model.route(alert.deliveryId, [
    { text: "Unexpected duplicate investigation." },
  ])
  expect(await Effect.runPromise(recoveredDispatch.schedulePending)).toBe(1)
  await eventually(
    () => rows(restarted, "SELECT name FROM timers"),
    (timers) => timers.length === 0,
  )
  expect(
    rows(restarted, "SELECT request_key, starts, outcome FROM turns"),
  ).toEqual(expectedTurns)
  expect(duplicate.calls()).toHaveLength(0)
  expect(await posted(restarted, thread)).toEqual([])
  expect(await Effect.runPromise(recovered.admission.pending)).toEqual([])
  expect(
    (await Effect.runPromise(recovered.admission.admit(alert))).status,
  ).toBe("duplicate")
  expect(await Effect.runPromise(recoveredDispatch.schedulePending)).toBe(0)
})
