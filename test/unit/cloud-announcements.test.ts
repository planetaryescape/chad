import { it } from "@effect/vitest"
import { Effect, Fiber, Redacted, Schema } from "effect"
import { ChatThread } from "effect/chat"
import { HttpClient, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { expect } from "vitest"
import { Announcement } from "../../src/cloud-connectors/Notice.ts"
import * as Announcements from "../../src/executor/Announcements.ts"

it.effect(
  "retries one immutable announcement after a lost acceptance and rejects a mismatched receipt or removed approval",
  () =>
    Effect.gen(function* () {
      const sent: Array<typeof Announcement.Type> = []
      let status = 503
      let actorId = "actor"
      const http = HttpClient.make((request, url) =>
        Effect.gen(function* () {
          expect(url.pathname).toBe("/api/persistence/notices/announce")
          expect(request.headers["x-chad-machine-id"]).toBe("laptop")
          if (request.body._tag !== "Uint8Array")
            return yield* Effect.die("Expected JSON")
          const raw: unknown = JSON.parse(
            new TextDecoder().decode(request.body.body),
          )
          const body = yield* Schema.decodeUnknownEffect(
            Schema.Struct({
              producer: Schema.TaggedStruct("Producer", {
                workspaceId: Schema.String,
                machineId: Schema.String,
              }),
              ...Announcement.fields,
            }),
          )(raw).pipe(Effect.orDie)
          expect(body.producer).toEqual({
            _tag: "Producer",
            workspaceId: "workspace",
            machineId: "laptop",
          })
          const { producer: _producer, ...event } = body
          sent.push(event)
          const responseStatus = status
          status = 200
          return HttpClientResponse.fromWeb(
            request,
            Response.json(
              {
                scope: {
                  _tag: "Machine",
                  workspaceId: "workspace",
                  machineId: "laptop",
                },
                key: `event:${JSON.stringify([body.plugin, body.eventId])}`,
                revision: 1,
                generation: 1,
                holds: true,
                recordedAt: 0,
                lastSentAt: null,
                text: body.text,
                target: {
                  connectionId: body.target.connectionId,
                  threadId: `discord:${body.target.threadId}`,
                  direct: null,
                },
                event: { plugin: body.plugin, eventId: body.eventId, actorId },
                attempts: 0,
                delivery: { _tag: "Pending" },
              },
              { status: responseStatus },
            ),
          )
        }),
      )
      const bind = yield* Announcements.make(
        {
          url: "https://cloud.example",
          machineId: "laptop",
          token: Redacted.make("fixture-machine-token"),
        },
        {
          workspaceId: "workspace",
          address: (thread) =>
            Effect.succeed({
              connectionId: "discord",
              threadId: thread.id,
              actorId: "actor",
            }),
          redact: (_, text) => text.replaceAll("private-title", "[redacted]"),
        },
      ).pipe(Effect.provideService(HttpClient.HttpClient, http))
      const input = {
        eventId: "delivery-id",
        thread: ChatThread.make("discord", "channel"),
        text: "private-title fixture-machine-token",
      }
      const pending = yield* bind("sentry-alerts")
        .publish(input)
        .pipe(Effect.forkChild)
      yield* TestClock.adjust("1 second")
      yield* Fiber.join(pending)
      expect(sent).toHaveLength(2)
      expect(sent[1]).toEqual(sent[0])
      expect(sent[0]?.text).toBe("[redacted] [machine credential]")
      actorId = "other-actor"
      expect(
        (yield* bind("sentry-alerts").publish(input).pipe(Effect.flip)).reason,
      ).toBe("Unavailable")
      actorId = "actor"
      status = 403
      expect(
        (yield* bind("sentry-alerts").publish(input).pipe(Effect.flip)).reason,
      ).toBe("Forbidden")
      expect(sent).toHaveLength(4)
    }),
)
