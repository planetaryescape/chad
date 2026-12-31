import { createServer } from "node:http"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as NodeServices from "@effect/platform-node/NodeServices"
import {
  Context,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  Redacted,
  Schema,
} from "effect"
import { Chat, ChatInteraction, ChatTest } from "effect/chat"
import { FetchHttpClient } from "effect/http"
import { KeyValueStore } from "effect/persistence"
import { expect, test } from "vitest"
import * as Activity from "../../src/Activity.ts"
import * as StoredConnections from "../../src/Connections.ts"
import * as Messages from "../../src/Messages.ts"
import * as Repo from "../../src/Repo.ts"
import * as Secrets from "../../src/Secrets.ts"
import * as Settings from "../../src/Settings.ts"
import * as Skills from "../../src/Skills.ts"
import * as Connector from "../../src/cloud-connectors/Client.ts"
import * as Format from "../../src/daemon/Format.ts"
import * as Mcp from "../../src/daemon/Mcp.ts"
import * as McpOAuth from "../../src/daemon/McpOAuth.ts"
import * as Notices from "../../src/daemon/Notices.ts"
import * as Once from "../../src/daemon/Once.ts"
import * as Packages from "../../src/daemon/Packages.ts"
import * as Plugins from "../../src/daemon/Plugins.ts"
import * as Server from "../../src/daemon/Server.ts"
import * as Volume from "../../src/daemon/Volume.ts"
import * as Admin from "../../src/executor/Admin.ts"
import * as Commands from "../../src/executor/Commands.ts"
import * as CommandState from "../../src/executor/CommandState.ts"
import * as Interactions from "../../src/executor/Interactions.ts"
import * as RemoteHttp from "../../src/executor/RemoteHttp.ts"
import { SecretButton } from "../../src/plugins/request-secret/Form.ts"
import { defaults } from "../../src/Timings.ts"

test("cloud commands queue status, preserve stop identities, save secrets locally, and recheck queued ownership", async () => {
  const directory = mkdtempSync(join(tmpdir(), "chad-cloud-commands-"))
  const requests: Array<{ path: string; body: unknown }> = []
  const claims = new Set<string>()
  const continuations: Array<unknown> = []
  let commandApproved = true
  const remote = createServer(async (request, response) => {
    const chunks: Array<Buffer> = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown))(
      Buffer.concat(chunks).toString(),
    )
    const path = request.url ?? ""
    requests.push({ path, body })
    response.setHeader("content-type", "application/json")
    if (path === "/api/connections/commands/authorize") {
      response.statusCode = commandApproved ? 200 : 403
      response.end(
        JSON.stringify(
          commandApproved
            ? { authorized: true }
            : { error: { reason: "forbidden" } },
        ),
      )
      return
    }
    if (path === "/claim") {
      const input = Schema.decodeUnknownSync(
        Schema.Struct({
          eventId: Schema.NonEmptyString,
          command: Schema.NonEmptyString,
        }),
      )(body)
      const fresh = !claims.has(input.eventId)
      claims.add(input.eventId)
      response.end(JSON.stringify(fresh))
      return
    }
    if (path === "/continued") {
      continuations.push(body)
      response.end("null")
      return
    }
    if (path === "/api/admin/machine/status") {
      response.end(
        JSON.stringify({
          recent: { failed: [], last: [], today: 0, week: 0 },
          timers: [],
        }),
      )
      return
    }
    if (path === "/api/connections/ingest") {
      const input = Schema.decodeUnknownSync(Connector.Incoming)(body)
      if (
        input.command === "status" ||
        input.command === "safe" ||
        input.command === "model" ||
        input.command === "mention"
      ) {
        response.end(
          JSON.stringify({
            _tag: "Admitted",
            request: {
              sessionId: "session",
              requestKey: "status-request",
              turnId: "status-turn",
              createdAt: 1,
              payload: {
                _tag: "Command",
                command: input.command,
                ...(input.command === "safe" && input.text !== ""
                  ? { to: input.text }
                  : {}),
                ...(input.model === undefined ? {} : { model: input.model }),
                ...(input.command === "mention"
                  ? { mention: { kind: input.threadKind, known: true } }
                  : {}),
                target: {
                  workspaceId: input.workspaceId,
                  connectionId: input.connectionId,
                  threadId: input.threadId,
                  actorId: input.actorId,
                  eventId: input.messageId,
                },
              },
            },
          }),
        )
        return
      }
      response.end(
        JSON.stringify({
          _tag: "StopRequested",
          sessionId: "session",
          control: null,
        }),
      )
      return
    }
    response.statusCode = 404
    response.end("{}")
  })
  await new Promise<void>((resolve) => remote.listen(0, "127.0.0.1", resolve))
  try {
    const address = remote.address()
    if (address === null || typeof address === "string")
      throw new Error("missing fixture address")
    await Effect.runPromise(
      Effect.gen(function* () {
        const config = {
          url: `http://127.0.0.1:${address.port}`,
          token: Redacted.make("fixture-token"),
          machineId: "machine",
        }
        const scope = yield* Effect.scope
        const context = yield* Layer.build(
          ChatTest.layer({ platform: "discord" }),
        )
        const chat = Context.get(context, Chat.Chat)
        const fixture = Context.get(context, ChatTest.ChatTest)
        const thread = yield* fixture.makeThread("direct")
        const volume = Volume.make(directory, join(directory, "run/chad.sock"))
        yield* Repo.prepare(volume.repo)
        const storedConnections = [
          {
            name: "local",
            kind: "local",
            owners: ["owner"],
            channels: ["kept"],
          },
        ] as const
        yield* StoredConnections.write(directory, storedConnections)
        const state = Server.makeState()
        const once = Once.make(defaults.onceWait)
        const notices = Notices.Notices.of({
          raise: () => Effect.void,
          record: () => Effect.void,
          clear: () => Effect.void,
          arrived: () => Effect.void,
          problems: () => [],
          held: Effect.succeed([]),
          announce: () => Effect.undefined,
        })
        const mcp = yield* Mcp.make({
          scope,
          home: directory,
          lookup: () => Effect.succeedNone,
          oauth: yield* McpOAuth.make({
            data: directory,
            timeout: defaults.mcpLogin,
          }),
          hidden: once.filled,
        })
        const host = yield* Plugins.make({
          entries: [],
          owners: () => ["discord:owner"],
          reserved: Interactions.ownIds,
          timezone: () => "UTC",
          timings: defaults,
          stopping: () => undefined,
          notices,
          turns: () => ({
            start: () => Effect.die("unexpected turn"),
            queue: () => Effect.die("unexpected turn"),
            schedule: () => Effect.die("unexpected timer"),
            cancel: () => Effect.die("unexpected timer"),
            scheduled: () => Effect.succeed([]),
          }),
          scrubBuildError: (_, text) => Effect.succeed(text),
          persistence: {
            store: () => KeyValueStore.layerMemory,
            activity: Activity.Activity.of({
              recent: () => Effect.succeed({ turns: [], next: null }),
            }),
          },
        }).pipe(Effect.provideService(Chat.Chat, chat))
        const repository = yield* Admin.make({
          config,
          volume,
          state,
          running: { list: () => [], set: () => Effect.void },
          apply: {
            repo: volume.repo,
            data: directory,
            scrubLoadError: (_, message) => Effect.succeed(message),
            formatDeadline: defaults.prettierFormat,
            forced: false,
            initial: "off",
            plugins: host,
            packages: Packages.make({
              repo: volume.repo,
              cache: join(directory, "cache"),
              deadline: defaults.packageInstall,
              stop: defaults.packageStop,
            }),
            mcp,
            bundled: [],
            settings: Settings.empty,
            persona: "",
            skills: {
              repo: Skills.none,
              bundled: Skills.none,
              bundledDirectory: "",
            },
            notices,
            scope,
            zoned: () => undefined,
            announce: () => Effect.void,
          },
        })
        const connectionCommands = yield* Deferred.await(state.commands)
        for (const change of [
          { _tag: "ChannelAdd", name: "local", id: "new" },
          { _tag: "ChannelRemove", name: "local", id: "kept" },
        ] as const) {
          expect(
            yield* connectionCommands.change(change, "owner").pipe(Effect.flip),
          ).toMatchObject({ reason: "cloud-policy" })
          expect(yield* StoredConnections.read(directory)).toEqual(
            storedConnections,
          )
        }
        const clientContext = yield* Layer.build(Connector.layer(config))
        const request = yield* RemoteHttp.make(config)
        const commandState = yield* CommandState.make(config)
        const commandExecution = {
          sessionId: "session",
          requestKey: "safe-request",
          turnId: "safe-turn",
          attemptId: "safe-attempt",
          machine: {
            machineId: config.machineId,
            incarnationId: "safe-process",
          },
        }
        const verify = commandState.authorize(commandExecution).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        )
        let current = true
        let targetMachine: string | null = "machine"
        let continuationAccepted = true
        const connection = {
          name: "discord",
          owners: () => ["owner"],
          channels: () => [],
          format: Format.of("discord"),
          rename: () => undefined,
          current: () => current,
        }
        const factory = yield* Commands.make({
          workspaceId: "workspace",
          machineId: config.machineId,
          connection,
          client: Context.get(clientContext, Connector.Client),
          repository: Effect.succeed(repository),
          mcp,
          once,
          claim: ({ eventId, command, thread, userId }) =>
            request(
              "/claim",
              {
                eventId,
                command,
                threadId: thread.id,
                actorId: userId,
              },
              Schema.Boolean,
            ),
          accepted: () => Effect.void,
          secretTarget: () =>
            Effect.succeed(
              targetMachine === null ? null : { machineId: targetMachine },
            ),
          secretSaved: (input) =>
            request(
              "/continued",
              {
                eventId: input.eventId,
                tag: input.tag,
                name: input.name,
              },
              Schema.Null,
            ).pipe(Effect.map(() => continuationAccepted)),
        }).pipe(Effect.provideService(Chat.Chat, chat))
        const routerContext = yield* Layer.build(
          Interactions.layer({
            connection,
            plugins: Effect.succeed(host),
            commands: factory.commands,
            native: factory.native,
            once,
          }),
        ).pipe(Effect.provideService(Chat.Chat, chat))
        const handler = Context.get(routerContext, ChatInteraction.Handler)
        const posted = Effect.fnUntraced(function* (fragment: string) {
          for (;;) {
            const messages = yield* fixture.messages(thread)
            const found = messages.find((message) =>
              message.text.includes(fragment),
            )
            if (found !== undefined) return found
            yield* Effect.yieldNow
          }
        })
        const status = yield* fixture.command(thread, "status", {
          userId: "owner",
        })
        const before = (yield* fixture.messages(thread)).length
        yield* handler.command(status)
        yield* handler.command(status)
        expect((yield* fixture.messages(thread)).length).toBe(before)
        const statuses = requests.filter(
          ({ path }) => path === "/api/connections/ingest",
        )
        expect(statuses).toHaveLength(2)
        expect(statuses[0]?.body).toEqual(statuses[1]?.body)
        expect(statuses[0]?.body).toMatchObject({
          command: "status",
          text: "",
          actorId: "owner",
          threadId: thread.id,
        })
        expect(requests.some(({ path }) => path === "/claim")).toBe(false)
        for (const [text, expected] of [
          [" ON ", "on"],
          ["off", "off"],
          ["unrecognized-private-value", ""],
        ]) {
          const safe = yield* fixture.command(thread, "safe", {
            userId: "owner",
            text,
          })
          yield* handler.command(safe)
          yield* handler.command(safe)
          const sent = requests.filter(
            ({ path }) => path === "/api/connections/ingest",
          )
          expect(sent.at(-1)?.body).toMatchObject({
            command: "safe",
            text: expected,
          })
          expect(sent.at(-1)?.body).toEqual(sent.at(-2)?.body)
        }
        expect(repository.safe()).toBe("off")
        expect(requests.some(({ path }) => path === "/claim")).toBe(false)
        expect(JSON.stringify(requests)).not.toContain(
          "unrecognized-private-value",
        )
        for (const [text, expected] of [
          [" OFF ", "off"],
          ["on", "on"],
          ["", ""],
        ]) {
          const mention = yield* fixture.command(thread, "mention", {
            userId: "owner",
            text,
          })
          const before = (yield* fixture.messages(thread)).length
          yield* handler.command(mention)
          yield* handler.command(mention)
          const sent = requests.filter(
            ({ path }) => path === "/api/connections/ingest",
          )
          expect(sent.at(-1)?.body).toMatchObject({
            command: "mention",
            text: expected,
            threadKind: "direct",
          })
          expect(sent.at(-1)?.body).toEqual(sent.at(-2)?.body)
          expect((yield* fixture.messages(thread)).length).toBe(before)
        }
        for (const [text, settings] of [
          ["", {}],
          [
            "openai/next --subagent none --fast off",
            { main: "openai/next", subagent: null, fast: false },
          ],
        ] as const) {
          const model = yield* fixture.command(thread, "model", {
            userId: "owner",
            text,
          })
          yield* handler.command(model)
          yield* handler.command(model)
          const sent = requests.filter(
            ({ path }) => path === "/api/connections/ingest",
          )
          expect(sent.at(-1)?.body).toMatchObject({
            command: "model",
            text: "",
            model: settings,
          })
          expect(sent.at(-1)?.body).toEqual(sent.at(-2)?.body)
        }
        const stop = yield* fixture.command(thread, "stop", { userId: "owner" })
        yield* handler.command({
          ...stop,
          raw: { id: "stable-stop", token: "raw-only-token" },
        })
        yield* handler.command({
          ...stop,
          raw: { id: "stable-stop", token: "raw-only-token" },
        })
        const ingested = requests.filter(
          ({ path }) => path === "/api/connections/ingest",
        )
        expect(ingested.slice(-2).map(({ body }) => body)).toEqual([
          expect.objectContaining({
            messageId: "interaction/stable-stop",
            command: "stop",
            text: "",
          }),
          expect.objectContaining({
            messageId: "interaction/stable-stop",
            command: "stop",
            text: "",
          }),
        ])
        const secretMessage = yield* chat.post(thread, {
          markdown: "Secret request",
          actions: [SecretButton.of("TOKEN/0123456789ab")],
        })
        const click = yield* fixture.click(secretMessage.id, SecretButton.id, {
          userId: "owner",
        })
        targetMachine = "executor-b"
        expect(yield* handler.click(click)).toEqual(ChatInteraction.ack)
        expect(
          Option.isNone(yield* Secrets.lookup(directory, {})("TOKEN")),
        ).toBe(true)
        expect(existsSync(Secrets.file(directory))).toBe(false)
        yield* posted(
          Messages.cloudSecretExecutorHandoff("TOKEN", "executor-b"),
        )
        targetMachine = null
        expect(yield* handler.click(click)).toEqual(ChatInteraction.ack)
        targetMachine = "machine"
        const opened = yield* handler.click(click)
        if (opened._tag !== "OpenModal")
          return yield* Effect.die("missing secret form")
        const submit = yield* fixture.submit(click, opened, {
          value: "private-local-value",
          note: "local fixture",
        })
        yield* handler.submit({ ...submit, userId: "stranger" })
        expect(
          Option.isNone(yield* Secrets.lookup(directory, {})("TOKEN")),
        ).toBe(true)
        yield* factory.native.secret({
          id: "secret-form",
          metadata: "TOKEN/0123456789ab",
          values: { value: "private-local-value", note: "local fixture" },
          thread,
          userId: "owner",
          messageId: secretMessage.id,
          raw: { id: "stable-secret", token: "raw-only-token" },
        })
        expect(
          Option.isSome(yield* Secrets.lookup(directory, {})("TOKEN")),
        ).toBe(true)
        expect(continuations).toEqual([
          {
            eventId: "interaction/stable-secret",
            tag: "0123456789ab",
            name: "TOKEN",
          },
        ])
        expect([...once.filled()]).toContain("private-local-value")
        targetMachine = "executor-b"
        yield* factory.native.secret({
          id: "secret-form",
          metadata: "TOKEN/0123456789ab",
          values: { value: "wrong-machine-value", note: undefined },
          thread,
          userId: "owner",
          messageId: secretMessage.id,
          raw: { id: "wrong-machine-secret" },
        })
        expect(yield* Secrets.lookup(directory, {})("TOKEN")).toMatchObject({
          _tag: "Some",
          value: { value: "private-local-value" },
        })
        targetMachine = "machine"
        continuationAccepted = false
        yield* factory.native.secret({
          id: "secret-form",
          metadata: "TOKEN/0123456789ab",
          values: { value: "private-local-value", note: undefined },
          thread,
          userId: "owner",
          messageId: secretMessage.id,
          raw: { id: "changed-after-write" },
        })
        yield* posted(Messages.cloudSecretStoredNoResume("TOKEN"))
        continuationAccepted = true
        const targetQueue = yield* Deferred.await(state.queue)
        const targetHeld = yield* Deferred.make<void>()
        const targetRelease = yield* Deferred.make<void>()
        const targetBlocker = yield* targetQueue
          .run(
            Deferred.succeed(targetHeld, undefined).pipe(
              Effect.andThen(Deferred.await(targetRelease)),
            ),
            "target reassignment",
          )
          .pipe(Effect.forkChild)
        yield* Deferred.await(targetHeld)
        const reassignedSecret = yield* factory.native
          .secret({
            id: "secret-form",
            metadata: "TOKEN/0123456789ab",
            values: { value: "reassigned-machine-value", note: undefined },
            thread,
            userId: "owner",
            messageId: secretMessage.id,
            raw: { id: "reassigned-secret" },
          })
          .pipe(Effect.forkChild)
        yield* posted(Messages.queueWaiting("target reassignment"))
        targetMachine = "executor-b"
        yield* Deferred.succeed(targetRelease, undefined)
        yield* Fiber.join(targetBlocker)
        yield* Fiber.join(reassignedSecret)
        expect(yield* Secrets.lookup(directory, {})("TOKEN")).toMatchObject({
          _tag: "Some",
          value: { value: "private-local-value" },
        })
        targetMachine = "machine"
        yield* factory.native.mcpBegin({
          id: "mcp-login",
          value: "missing-server",
          thread,
          messageId: secretMessage.id,
          userId: "owner",
          raw: { id: "stable-mcp-begin" },
        })
        yield* factory.native.mcpFinish({
          id: "mcp-login-form",
          metadata: "missing-server",
          values: {
            address: "https://localhost/callback?code=private-callback-code",
          },
          thread,
          messageId: secretMessage.id,
          userId: "owner",
          raw: { id: "stable-mcp-finish" },
        })
        const beforeInvalidModel = requests.filter(
          ({ path }) => path === "/api/connections/ingest",
        ).length
        const event = yield* fixture.userPosts(thread, {
          authorId: "owner",
          text: "/model invalid-command private-command-argument",
        })
        if (event._tag !== "MessageCreated")
          return yield* Effect.die("missing event")
        expect(yield* factory.text(event)).toBe(true)
        yield* posted(Messages.modelUsage)
        const afterModel = (yield* fixture.messages(thread)).length
        expect(yield* factory.text(event)).toBe(true)
        expect((yield* fixture.messages(thread)).length).toBe(afterModel)
        expect(
          requests.filter(({ path }) => path === "/api/connections/ingest"),
        ).toHaveLength(beforeInvalidModel)
        const normal = yield* fixture.userPosts(thread, {
          authorId: "owner",
          text: "normal chat",
        })
        if (normal._tag !== "MessageCreated")
          return yield* Effect.die("missing event")
        expect(yield* factory.text(normal)).toBe(false)
        for (const to of ["on", "on", "off"] as const) {
          yield* repository.run(
            { _tag: "Safe", to },
            { session: undefined, chat: true, verify },
            () => Effect.void,
          )
          expect(repository.safe()).toBe(to === "on" ? "toggle" : "off")
        }
        const queue = yield* Deferred.await(state.queue)
        const held = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const waiting = yield* Deferred.make<void>()
        const blocker = yield* queue
          .run(
            Deferred.succeed(held, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
            ),
          )
          .pipe(Effect.forkChild)
        yield* Deferred.await(held)
        const safe = yield* repository
          .run(
            { _tag: "Safe", to: "on" },
            { session: undefined, chat: true, verify },
            () => Deferred.succeed(waiting, undefined).pipe(Effect.asVoid),
          )
          .pipe(Effect.forkChild)
        yield* Deferred.await(waiting)
        const staleSecret = yield* factory.native
          .secret({
            id: "secret-form",
            metadata: "TOKEN/0123456789ab",
            values: { value: "revoked-owner-value", note: undefined },
            thread,
            userId: "owner",
            messageId: secretMessage.id,
            raw: { id: "revoked-secret" },
          })
          .pipe(Effect.forkChild)
        yield* posted(Messages.queueWaiting("a command"))
        commandApproved = false
        current = false
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(blocker)
        yield* Fiber.join(safe)
        yield* Fiber.join(staleSecret)
        expect(repository.safe()).toBe("off")
        expect(yield* Secrets.lookup(directory, {})("TOKEN")).toMatchObject({
          _tag: "Some",
          value: { value: "private-local-value" },
        })
        expect(JSON.stringify(requests)).not.toContain("private-local-value")
        expect(JSON.stringify(requests)).not.toContain("wrong-machine-value")
        expect(JSON.stringify(requests)).not.toContain(
          "reassigned-machine-value",
        )
        expect(JSON.stringify(requests)).not.toContain(
          "private-command-argument",
        )
        expect(JSON.stringify(requests)).not.toContain("raw-only-token")
        expect(JSON.stringify(requests)).not.toContain("private-callback-code")
        expect(JSON.stringify(yield* fixture.calls)).not.toContain(
          "private-local-value",
        )
        expect(JSON.stringify(yield* fixture.calls)).not.toContain(
          "private-callback-code",
        )
      }).pipe(
        Effect.scoped,
        Effect.provide([NodeServices.layer, FetchHttpClient.layer]),
      ),
    )
  } finally {
    await new Promise<void>((resolve, reject) =>
      remote.close((error) => (error ? reject(error) : resolve())),
    )
    rmSync(directory, { recursive: true, force: true })
  }
})
