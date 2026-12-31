// Cron next-run times in Pacific/Auckland across both daylight saving changes of 2026. The dates are real ones,
// because the source of effect's `Cron` warns that `next` near a gap is not guaranteed to be the nearest match.
import { expect, test } from "vitest"
import { it } from "@effect/vitest"
import { SqliteClient } from "@effect/sql-sqlite-node"
import {
  DateTime,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
} from "effect"
import { Chat, ChatThread } from "effect/chat"
import { HttpClient } from "effect/http"
import { KeyValueStore } from "effect/persistence"
import { TestClock } from "effect/testing"
import { next } from "../../src/daemon/Timers.ts"
import * as Contributions from "../../src/daemon/Contributions.ts"
import * as Plugin from "../../src/Plugin.ts"
import { Activity } from "../../src/Activity.ts"
import cron from "../../src/plugins/cron/index.ts"
import * as Jobs from "../../src/plugins/cron/Jobs.ts"
import type { Turn, TurnEnded } from "../../src/Session.ts"
import { Turns } from "../../src/Turns.ts"

const after = (cron: string, from: string) => {
  const result = next(cron, "Pacific/Auckland", Date.parse(from))
  if (result._tag === "Failure") throw new Error(result.failure)
  return new Date(result.success).toISOString()
}

test("a time in the hour that spring skips runs once, moved on by the gap, and a time in the hour that autumn repeats runs once, on its first occurrence", () => {
  // 27 September 2026: 02:00 NZST jumps to 03:00 NZDT, so 02:30 runs at 03:30 NZDT.
  expect(after("30 2 * * *", "2026-09-26T12:00:00Z")).toBe(
    "2026-09-26T14:30:00.000Z",
  )
  // The hour after the gap is there as usual.
  expect(after("0 * * * *", "2026-09-26T13:30:00Z")).toBe(
    "2026-09-26T14:00:00.000Z",
  )
  // 5 April 2026: 03:00 NZDT falls back to 02:00 NZST. 02:30 runs on its first occurrence, 13:30Z, and next on the
  // following day, not again an hour later.
  expect(after("30 2 * * *", "2026-04-04T12:00:00Z")).toBe(
    "2026-04-04T13:30:00.000Z",
  )
  expect(after("30 2 * * *", "2026-04-04T13:30:00Z")).toBe(
    "2026-04-05T14:30:00.000Z",
  )
  // An hourly job runs at 02:00 NZDT and next at 03:00 NZST, missing the repeated hour.
  expect(after("0 * * * *", "2026-04-04T13:00:00Z")).toBe(
    "2026-04-04T15:00:00.000Z",
  )
})

it.effect(
  "recovers immutable pause handoffs from SQLite after failed and lost acceptance without raw Chat authority",
  () =>
    Effect.gen(function* () {
      const store = yield* KeyValueStore.KeyValueStore
      const jobs = KeyValueStore.toSchemaStore(store, Jobs.Job)
      const job: Jobs.Job = {
        name: "daily",
        id: "job-id",
        prompt: Jobs.wrap("daily", "Read the news."),
        thread: "discord:original",
        cron: "0 9 * * *",
        enabled: true,
        notify: false,
        failures: 2,
      }
      yield* jobs.set(job.name, job)
      // Old pauses have no checkpoint and must never be replayed.
      yield* jobs.set("historical", {
        ...job,
        name: "historical",
        enabled: false,
      })
      yield* jobs.set("broken", {
        ...job,
        name: "broken",
        enabled: false,
        announcements: [{ eventId: "broken", thread: "invalid", text: "kept" }],
      })
      yield* jobs.set("other", { ...job, name: "other", id: "other-id" })
      const scheduled = yield* Deferred.make<void>()
      const lost = yield* Deferred.make<void>()
      const cleared = yield* Deferred.make<void>()
      type Event = Parameters<Plugin.Announcements["Service"]["publish"]>[0]
      const attempts: Event[] = []
      const accepted = new Map<string, Event>()
      let mode: "unavailable" | "lost" | "accept" = "unavailable"
      const turns = Turns.of({
        start: () => Effect.succeed({ _tag: "Stopped" }),
        queue: () => Effect.void,
        schedule: () =>
          Deferred.succeed(scheduled, undefined).pipe(Effect.asVoid),
        cancel: () => Effect.void,
        scheduled: () => Effect.succeed([]),
      })
      const publisher = Plugin.Announcements.of({
        publish: Effect.fnUntraced(function* (event) {
          const saved = Option.getOrThrow(
            yield* jobs.get(job.name).pipe(Effect.orDie),
          )
          expect(
            saved.announcements?.some(
              (pending) => pending.eventId === event.eventId,
            ),
          ).toBe(true)
          attempts.push(event)
          if (mode === "unavailable")
            return yield* new Plugin.AnnouncementError({
              reason: "Unavailable",
            })
          const previous = accepted.get(event.eventId)
          if (previous !== undefined) expect(event).toEqual(previous)
          accepted.set(event.eventId, event)
          if (mode === "lost") {
            if (accepted.size === 2) yield* Deferred.succeed(lost, undefined)
            return yield* new Plugin.AnnouncementError({
              reason: "Unavailable",
            })
          }
          // Owner edits arriving while publish waits must survive acknowledgement.
          yield* jobs
            .set(job.name, {
              ...saved,
              thread: "discord:latest",
              prompt: "owner edit during acceptance",
            })
            .pipe(Effect.orDie)
          if (saved.announcements?.length === 1)
            yield* Deferred.succeed(cleared, undefined)
        }),
      })
      const activate = Effect.fnUntraced(function* () {
        const into = Contributions.empty()
        const context = {
          name: "cron",
          store,
          owners: [],
          [Contributions.key]: into,
        }
        // Plugin.make widens requirements to all host services. Raw Chat dies on any call;
        // cron must use only Announcements for background sends.
        yield* Layer.build(
          cron.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(Plugin.PluginContext, context),
                Layer.succeed(Plugin.Announcements, publisher),
                Layer.succeed(Turns, turns),
                DateTime.layerCurrentZoneNamed("UTC"),
                Layer.mock(Chat.Chat, {}),
                Layer.mock(Activity, {}),
                Layer.succeed(
                  HttpClient.HttpClient,
                  HttpClient.make(() => Effect.die("Unexpected HTTP call")),
                ),
                Layer.succeed(FileSystem.FileSystem, FileSystem.makeNoop({})),
                Path.layer,
              ),
            ),
          ),
        )
        return into
      })
      const turn: Turn = {
        id: "turn-one",
        session: {
          id: "session",
          thread: ChatThread.make("discord", "original"),
          kind: "direct",
          directory: "/work",
        },
        origin: {
          _tag: "Plugin",
          plugin: "cron",
          label: job.name,
          queuedFor: Jobs.timerName(job),
        },
        prompt: job.prompt,
        startedAt: DateTime.makeUnsafe(0),
        resumed: false,
      }
      const end = (turn: Turn): TurnEnded => ({
        turn,
        outcome: {
          _tag: "Failed",
          reason: {
            _tag: "ModelError",
            reason: "InvalidRequestError",
            message: "invalid request",
            retries: 0,
          },
        },
        steers: [],
        appended: [],
      })
      yield* Effect.gen(function* () {
        const first = yield* activate()
        for (const hook of first.afterTurn) yield* hook.run(end(turn))
        const paused = Option.getOrThrow(yield* jobs.get(job.name))
        expect(paused.enabled).toBe(false)
        expect(paused.announcements).toHaveLength(1)
        expect(accepted.size).toBe(0)
        // Resume and pause again before the older handoff is accepted.
        yield* jobs.set(job.name, {
          ...paused,
          enabled: true,
          failures: 2,
          thread: "discord:changed",
        })
        for (const hook of first.afterTurn)
          yield* hook.run(end({ ...turn, id: "turn-two" }))
      }).pipe(Effect.scoped)
      const pending = Option.getOrThrow(yield* jobs.get(job.name)).announcements
      expect(pending).toHaveLength(2)
      expect(pending?.map((event) => event.thread)).toEqual([
        "discord:original",
        "discord:changed",
      ])
      mode = "lost"
      yield* Effect.gen(function* () {
        const reopened = yield* activate()
        const scope = yield* Effect.scope
        for (const run of reopened.background)
          yield* run(scope).pipe(Effect.forkScoped)
        yield* Deferred.await(lost)
        yield* Deferred.await(scheduled)
        expect(
          Option.getOrThrow(yield* jobs.get(job.name)).announcements,
        ).toEqual(pending)
        mode = "accept"
        yield* TestClock.adjust("5 seconds")
        yield* Deferred.await(cleared)
        while (
          Option.getOrThrow(yield* jobs.get(job.name)).announcements?.length !==
          0
        ) {
          yield* Effect.yieldNow
        }
      }).pipe(Effect.scoped)
      const recovered = Option.getOrThrow(yield* jobs.get(job.name))
      expect(recovered.thread).toBe("discord:latest")
      expect(recovered.prompt).toBe("owner edit during acceptance")
      expect(accepted.size).toBe(2)
      for (const event of attempts) {
        expect({ ...event, thread: ChatThread.toString(event.thread) }).toEqual(
          pending?.find((saved) => saved.eventId === event.eventId),
        )
      }
      expect(
        Option.getOrThrow(yield* jobs.get("broken")).announcements,
      ).toEqual([{ eventId: "broken", thread: "invalid", text: "kept" }])
      expect(
        Option.getOrThrow(yield* jobs.get("historical")).announcements,
      ).toBeUndefined()
    }).pipe(
      Effect.scoped,
      Effect.provide(
        KeyValueStore.layerSql({ table: "cron_jobs" }).pipe(
          Layer.provide(SqliteClient.layer({ filename: ":memory:" })),
        ),
      ),
    ),
)
