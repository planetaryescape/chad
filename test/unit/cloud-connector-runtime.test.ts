import { it } from "@effect/vitest"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import {
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Queue,
  Schema,
} from "effect"
import {
  ChatAdapter,
  ChatHandler,
  ChatInteraction,
  ChatTest,
} from "effect/chat"
import { HttpClient, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { expect } from "vitest"
import * as Connector from "../../src/cloud-connectors/Client.ts"
import * as Runtime from "../../src/cloud-connectors/Runtime.ts"
import { StopButton } from "../../src/daemon/StatusMessage.ts"
import { SecretButton } from "../../src/plugins/request-secret/Form.ts"
import { defaults } from "../../src/Timings.ts"

it.effect(
  "runs scoped intake without executor services, refreshes cloud owners, refuses sensitive controls and closes on revocation",
  () =>
    Effect.gen(function* () {
      const fixtureContext = yield* Layer.build(
        ChatTest.layer({ platform: "discord" }),
      )
      const fixture = Context.get(fixtureContext, ChatTest.ChatTest)
      const adapter = yield* Context.get(
        fixtureContext,
        ChatAdapter.Registry,
      ).get("discord")
      const thread = yield* fixture.makeThread("direct")
      const ports = yield* Deferred.make<{
        messages: ChatHandler.ChatHandler["Service"]
        interactions: ChatInteraction.Handler["Service"]
      }>()
      const closed = yield* Deferred.make<void>()
      const passes = yield* Queue.unbounded<void>()
      const incoming: Array<typeof Connector.Incoming.Type> = []
      const paths: Array<string> = []
      let actors = ["original-owner"]
      let revoked = false
      const http = HttpClient.make((request, url) =>
        Effect.gen(function* () {
          expect(request.headers["x-chad-client-id"]).toBe("connector-client")
          expect(request.headers["x-chad-machine-id"]).toBeUndefined()
          expect(request.headers.authorization).toBe("Bearer scoped-fixture")
          paths.push(url.pathname)
          let body: unknown
          if (request.body._tag === "Uint8Array")
            body = yield* Schema.decodeEffect(
              Schema.fromJsonString(Schema.Unknown),
            )(new TextDecoder().decode(request.body.body)).pipe(Effect.orDie)
          let result: unknown
          if (url.pathname === "/api/connections/policy") {
            result = {
              workspaceId: "workspace",
              connectionId: "discord",
              actorIds: actors,
              revision: 1,
            }
          } else if (url.pathname === "/api/connections/mentions/initialize") {
            result = { initialized: true }
          } else if (url.pathname === "/api/connections/ingest") {
            const input = yield* Schema.decodeUnknownEffect(Connector.Incoming)(
              body,
            ).pipe(Effect.orDie)
            incoming.push(input)
            result = {
              _tag: "Admitted",
              request: {
                sessionId: "session",
                requestKey: input.messageId,
                turnId: input.messageId,
                createdAt: 1,
                payload: {
                  _tag: "Message",
                  source: "discord",
                  text: input.text,
                },
              },
            }
          } else {
            expect([
              "/api/persistence/notices/deliveries",
              "/api/persistence/chat/deliveries",
            ]).toContain(url.pathname)
            result = { items: [], next: null }
            if (url.pathname === "/api/persistence/chat/deliveries")
              yield* Queue.offer(passes, undefined)
          }
          return HttpClientResponse.fromWeb(
            request,
            Response.json(result, {
              status: revoked ? 403 : 200,
            }),
          )
        }),
      )
      const settings = yield* Schema.decodeEffect(Runtime.Settings)({
        url: "https://cloud.example",
        workspaceId: "workspace",
        connectorId: "hetzner",
        clientId: "connector-client",
        token: "scoped-fixture",
        ownershipGeneration: 3,
        connectionId: "discord",
        botToken: "bot-fixture",
      })
      const fiber = yield* Runtime.run({
        settings,
        platform: (connection) =>
          Layer.effectDiscard(
            Effect.gen(function* () {
              expect(connection.owners).toEqual(["original-owner"])
              yield* Effect.addFinalizer(() =>
                Deferred.succeed(closed, undefined),
              )
              const registry = yield* ChatAdapter.Registry
              yield* registry.register(adapter)
              yield* Deferred.succeed(ports, {
                messages: yield* ChatHandler.ChatHandler,
                interactions: yield* ChatInteraction.Handler,
              })
            }),
          ),
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provide(NodeSocket.layerWebSocketConstructor),
        Effect.forkScoped,
      )
      const { messages, interactions } = yield* Deferred.await(ports)
      yield* Queue.take(passes)
      const send = Effect.fnUntraced(function* (
        authorId: string,
        text: string,
      ) {
        const event = yield* fixture.userPosts(thread, { authorId, text })
        yield* messages.handle(event)
      })
      yield* send("stranger", "ignore me")
      yield* send("original-owner", "run remotely")
      expect(incoming.map((input) => input.text)).toEqual(["run remotely"])
      const command = yield* fixture.command(thread, "safe", {
        userId: "original-owner",
        text: "off",
      })
      expect((yield* interactions.command(command))._tag).toBe("Respond")
      expect(incoming.at(-1)).toMatchObject({
        command: "safe",
        text: "off",
        actorId: "original-owner",
      })
      const stopEvent = yield* fixture.command(thread, "stop", {
        userId: "original-owner",
      })
      const click = {
        _tag: "ButtonClicked" as const,
        id: SecretButton.id,
        value: "never-forward",
        thread,
        userId: "stranger",
        messageId: "message",
        raw: { id: "control-event" },
      }
      expect(yield* interactions.click(click)).toEqual(ChatInteraction.ack)
      expect(
        yield* interactions.click({ ...click, userId: "original-owner" }),
      ).toEqual(ChatInteraction.ack)
      const before = paths.length
      expect(
        yield* interactions.submit({
          _tag: "ModalSubmitted",
          id: "secret-form",
          metadata: "do-not-forward",
          thread,
          userId: "original-owner",
          values: { value: "private-submission" },
          raw: {},
        }),
      ).toEqual(ChatInteraction.close)
      expect(paths.length).toBe(before)
      actors = ["replacement-owner"]
      yield* TestClock.adjust(defaults.messagePoll)
      yield* Queue.take(passes)
      yield* send("original-owner", "removed")
      yield* send("replacement-owner", "new owner")
      expect(incoming.at(-1)).toMatchObject({
        actorId: "replacement-owner",
        text: "new owner",
      })
      expect(incoming.some((input) => input.text === "removed")).toBe(false)
      expect(yield* interactions.command(stopEvent)).toMatchObject({
        _tag: "Respond",
      })
      expect(incoming.at(-1)?.text).toBe("new owner")
      const stop = yield* fixture.command(thread, "stop", {
        userId: "replacement-owner",
      })
      yield* interactions.click({
        _tag: "ButtonClicked",
        id: StopButton.id,
        thread,
        messageId: "message",
        userId: "replacement-owner",
        raw: stop.raw,
      })
      // The slash route also exercises the same current actor policy synchronously.
      yield* interactions.command(stop)
      expect(incoming.at(-1)).toMatchObject({
        command: "stop",
        actorId: "replacement-owner",
      })
      revoked = true
      yield* TestClock.adjust(defaults.messagePoll)
      expect(Exit.isFailure(yield* Fiber.await(fiber))).toBe(true)
      yield* Deferred.await(closed)
      expect(paths).toContain("/api/persistence/notices/deliveries")
      expect(paths).toContain("/api/persistence/chat/deliveries")
      expect(JSON.stringify(incoming)).not.toContain("private-submission")
    }).pipe(Effect.scoped),
)
