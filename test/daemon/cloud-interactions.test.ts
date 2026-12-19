import * as NodeServices from "@effect/platform-node/NodeServices"
import {
  Context,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  Queue,
  Schema,
} from "effect"
import { Chat, ChatInteraction, ChatTest, ChatThread } from "effect/chat"
import { FetchHttpClient } from "effect/http"
import { KeyValueStore } from "effect/persistence"
import { SqlClient } from "effect/sql"
import { expect, test } from "vitest"
import * as Activity from "../../src/Activity.ts"
import * as Plugin from "../../src/Plugin.ts"
import { defaults } from "../../src/Timings.ts"
import * as Format from "../../src/daemon/Format.ts"
import * as Once from "../../src/daemon/Once.ts"
import * as Plugins from "../../src/daemon/Plugins.ts"
import * as Interactions from "../../src/executor/Interactions.ts"
import { StopButton } from "../../src/daemon/StatusMessage.ts"
import {
  OnceButton,
  SecretButton,
  SecretForm,
} from "../../src/plugins/request-secret/Form.ts"
import {
  McpLoginButton,
  McpLoginPaste,
} from "../../src/plugins/request-mcp-login/Form.ts"

const makeHost = (entry: Plugins.Entry) =>
  Plugins.make({
    entries: [entry],
    owners: () => ["discord:owner"],
    reserved: Interactions.ownIds,
    timezone: () => "UTC",
    timings: defaults,
    stopping: () => undefined,
    notices: {
      raise: () => Effect.void,
      record: () => Effect.void,
      clear: () => Effect.void,
      arrived: () => Effect.void,
      problems: () => [],
      held: Effect.succeed([]),
      announce: () => Effect.undefined,
    },
    turns: () => ({
      start: () => Effect.die("unexpected turn"),
      queue: () => Effect.die("unexpected turn"),
      schedule: () => Effect.die("unexpected timer"),
      cancel: () => Effect.die("unexpected timer"),
      scheduled: () => Effect.die("unexpected timer"),
    }),
    scrubBuildError: (_, error) => Effect.succeed(error),
    persistence: {
      store: () => KeyValueStore.layerMemory,
      activity: {
        recent: () =>
          Effect.fail(new Activity.Unavailable({ reason: "unavailable" })),
      },
    },
  })

const commands: Interactions.CommandPorts = {
  stop: (event) =>
    Effect.succeed(ChatInteraction.respond({ markdown: event.id })),
  new: (event) =>
    Effect.succeed(ChatInteraction.respond({ markdown: event.id })),
  status: (event) =>
    Effect.succeed(ChatInteraction.respond({ markdown: event.id })),
  model: (event) =>
    Effect.succeed(ChatInteraction.respond({ markdown: event.text })),
  safe: (event) =>
    Effect.succeed(ChatInteraction.respond({ markdown: event.id })),
  mention: (event) =>
    Effect.succeed(ChatInteraction.respond({ markdown: event.id })),
}

const native: Interactions.NativePorts = {
  stop: () => Effect.die("unexpected native stop"),
  secretOpen: (event) =>
    Effect.succeed(SecretForm.open({ metadata: event.value })),
  secret: () => Effect.die("unexpected secret"),
  mcpBegin: () => Effect.die("unexpected MCP login"),
  mcpFinish: () => Effect.die("unexpected MCP login"),
}

test("cloud interactions dispatch real plugin buttons and modals with current per-connection ownership and registered decoding, without SQL", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const context = yield* Layer.build(
        ChatTest.layer({ platform: "discord" }),
      )
      const chat = Context.get(context, Chat.Chat)
      const fixture = Context.get(context, ChatTest.ChatTest)
      const thread = yield* fixture.makeThread("direct")
      let owners = ["owner"]
      let current = true
      const once = Once.make(defaults.onceWait)
      const nativeCompleted = yield* Queue.unbounded<string>()
      const values: Array<string> = []
      const button = ChatInteraction.button("plugin-button", {
        label: "Open",
        value: Schema.Literal("version-one"),
      })
      const form = ChatInteraction.modal("plugin-form", {
        title: "Plugin form",
        metadata: Schema.Literal("version-one"),
        fields: { text: ChatInteraction.textInput({ label: "Text" }) },
      })
      const group = ChatInteraction.group(button, form)
      const host = yield* makeHost({
        name: "fixture",
        plugin: Plugin.make(
          Plugin.interactions(
            group,
            Effect.gen(function* () {
              expect(
                Option.isNone(yield* Effect.serviceOption(SqlClient.SqlClient)),
              ).toBe(true)
              return group.of({
                "plugin-button": (event) =>
                  Effect.succeed(form.open({ metadata: event.value })),
                "plugin-form": (event) =>
                  Effect.sync(() => {
                    values.push(event.values.text)
                    return ChatInteraction.close
                  }),
              })
            }),
          ),
        ),
      }).pipe(Effect.provideService(Chat.Chat, chat))
      expect(host.skipped()).toEqual([])
      const routerContext = yield* Layer.build(
        Interactions.layer({
          connection: {
            name: "discord",
            owners: () => owners,
            current: () => current,
            channels: () => [],
            rename: () => undefined,
            format: Format.of("discord"),
          },
          plugins: Effect.succeed(host),
          commands,
          native: {
            stop: () =>
              Queue.offer(nativeCompleted, "stop").pipe(Effect.asVoid),
            secretOpen: Effect.fnUntraced(function* (event) {
              yield* Queue.offer(nativeCompleted, `open:${event.value}`)
              if (event.value === "FOREIGN") return ChatInteraction.ack
              return SecretForm.open({ metadata: event.value })
            }),
            secret: (event) =>
              Queue.offer(
                nativeCompleted,
                `${event.metadata}:${event.values.value}`,
              ).pipe(Effect.asVoid),
            mcpBegin: (event) =>
              Queue.offer(nativeCompleted, `begin:${event.value}`).pipe(
                Effect.asVoid,
              ),
            mcpFinish: (event) =>
              Queue.offer(
                nativeCompleted,
                `finish:${event.metadata}:${event.values.address}`,
              ).pipe(Effect.asVoid),
          },
          once,
        }),
      ).pipe(Effect.provideService(Chat.Chat, chat))
      const handler = Context.get(routerContext, ChatInteraction.Handler)
      const posted = yield* chat.post(thread, {
        markdown: "Plugin controls",
        actions: [button.of("version-one")],
      })
      const click = yield* fixture.click(posted.id, button.id, {
        userId: "owner",
      })
      expect(yield* handler.click({ ...click, userId: "stranger" })).toEqual(
        ChatInteraction.ack,
      )
      const opened = yield* fixture
        .interact(click)
        .pipe(Effect.provideService(ChatInteraction.Handler, handler))
      expect(opened._tag).toBe("OpenModal")
      if (opened._tag !== "OpenModal") return yield* Effect.die("no modal")
      const submit = yield* fixture.submit(click, opened, {
        text: "owner-submitted",
      })
      yield* handler.submit({ ...submit, userId: "stranger" })
      expect(values).toEqual([])
      yield* fixture
        .interact(submit)
        .pipe(Effect.provideService(ChatInteraction.Handler, handler))
      expect(values).toEqual(["owner-submitted"])
      owners = ["different-owner"]
      expect(yield* handler.click(click)).toEqual(ChatInteraction.ack)
      yield* handler.submit(submit)
      owners = ["owner"]
      current = false
      expect(yield* handler.click(click)).toEqual(ChatInteraction.ack)
      yield* handler.submit(submit)
      expect(values).toEqual(["owner-submitted"])
      current = true
      expect(
        yield* handler.click({ ...click, value: "invalid-version" }),
      ).toEqual(ChatInteraction.ack)
      for (const id of ["stop", "new", "status", "model", "safe", "mention"]) {
        const command = yield* fixture.command(thread, id, {
          userId: "owner",
          text: "provided argument",
        })
        expect((yield* handler.command(command))._tag).toBe("Respond")
        expect(
          yield* handler.command({ ...command, userId: "stranger" }),
        ).toMatchObject({ _tag: "Respond", visibility: "ephemeral" })
      }
      const request = once.open(ChatThread.toString(thread), "once-session")
      const requested = yield* chat.post(thread, {
        markdown: "One-off value",
        actions: [OnceButton.of(request.id)],
      })
      const onceClick = yield* fixture.click(requested.id, OnceButton.id, {
        userId: "owner",
      })
      expect(
        yield* handler.click({ ...onceClick, userId: "stranger" }),
      ).toEqual(ChatInteraction.ack)
      const onceOpened = yield* handler.click(onceClick)
      if (onceOpened._tag !== "OpenModal")
        return yield* Effect.die("no one-off modal")
      const onceSubmit = yield* fixture.submit(onceClick, onceOpened, {
        value: " private-one-off-value\n",
      })
      yield* handler.submit({ ...onceSubmit, userId: "stranger" })
      expect(once.waiting(request.id)).toBe(true)
      yield* handler.submit(onceSubmit)
      expect(yield* request.submitted).toBe("private-one-off-value")
      expect(once.scrub("once-session", "private-one-off-value")).toBe(
        Once.mask,
      )
      once.close(request.id)
      expect(yield* handler.click(onceClick)).toEqual(ChatInteraction.ack)
      const controls = yield* chat.post(thread, {
        markdown: "Native controls",
        actions: [
          StopButton.of(),
          SecretButton.of("TOKEN"),
          McpLoginButton.of("fixture"),
          McpLoginPaste.of("fixture"),
        ],
      })
      const stopClick = yield* fixture.click(controls.id, StopButton.id, {
        userId: "owner",
      })
      yield* handler.click({ ...stopClick, userId: "stranger" })
      yield* handler.click(stopClick)
      expect(yield* Queue.take(nativeCompleted)).toBe("stop")
      const secretClick = yield* fixture.click(controls.id, SecretButton.id, {
        userId: "owner",
      })
      yield* handler.click({ ...secretClick, userId: "stranger" })
      const secretOpened = yield* handler.click(secretClick)
      expect(yield* Queue.take(nativeCompleted)).toBe("open:TOKEN")
      if (secretOpened._tag !== "OpenModal")
        return yield* Effect.die("no secret modal")
      const secretSubmit = yield* fixture.submit(secretClick, secretOpened, {
        value: "private-secret-canary",
        note: "fixture note",
      })
      yield* handler.submit({ ...secretSubmit, userId: "stranger" })
      yield* handler.submit(secretSubmit)
      expect(yield* Queue.take(nativeCompleted)).toBe(
        "TOKEN:private-secret-canary",
      )
      const foreignControl = yield* chat.post(thread, {
        markdown: "Secret callback refusal",
        actions: [SecretButton.of("FOREIGN")],
      })
      const foreignClick = yield* fixture.click(
        foreignControl.id,
        SecretButton.id,
        { userId: "owner" },
      )
      expect(yield* handler.click(foreignClick)).toEqual(ChatInteraction.ack)
      expect(yield* Queue.take(nativeCompleted)).toBe("open:FOREIGN")
      const begin = yield* fixture.click(controls.id, McpLoginButton.id, {
        userId: "owner",
      })
      yield* handler.click(begin)
      expect(yield* Queue.take(nativeCompleted)).toBe("begin:fixture")
      const paste = yield* fixture.click(controls.id, McpLoginPaste.id, {
        userId: "owner",
      })
      const loginOpened = yield* handler.click(paste)
      if (loginOpened._tag !== "OpenModal")
        return yield* Effect.die("no login modal")
      const loginSubmit = yield* fixture.submit(paste, loginOpened, {
        address: "https://fixture.invalid/callback?code=private-oauth-canary",
      })
      yield* handler.submit({ ...loginSubmit, userId: "stranger" })
      yield* handler.submit(loginSubmit)
      expect(yield* Queue.take(nativeCompleted)).toBe(
        "finish:fixture:https://fixture.invalid/callback?code=private-oauth-canary",
      )
      expect(yield* Queue.size(nativeCompleted)).toBe(0)
    }).pipe(
      Effect.scoped,
      Effect.provide([NodeServices.layer, FetchHttpClient.layer]),
    ),
  )
})

test("cloud interactions wait for real plugin activation, discard stale forms, and recheck ownership after a swap gate", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const context = yield* Layer.build(
        ChatTest.layer({ platform: "discord" }),
      )
      const chat = Context.get(context, Chat.Chat)
      const fixture = Context.get(context, ChatTest.ChatTest)
      const thread = yield* fixture.makeThread("direct")
      let owners = ["owner"]
      const closing = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const calls: Array<string> = []
      const button = ChatInteraction.button("versioned-button", {
        label: "Open",
        value: Schema.String,
      })
      const firstForm = ChatInteraction.modal("versioned-form", {
        title: "First",
        metadata: Schema.Literal("old"),
        fields: { text: ChatInteraction.textInput({ label: "Text" }) },
      })
      const nextForm = ChatInteraction.modal("versioned-form", {
        title: "Next",
        metadata: Schema.Literal("new"),
        fields: { text: ChatInteraction.textInput({ label: "Text" }) },
      })
      const first = ChatInteraction.group(button, firstForm)
      const next = ChatInteraction.group(button, nextForm)
      const host = yield* makeHost({
        name: "fixture",
        plugin: Plugin.make(
          Layer.effectDiscard(
            Effect.addFinalizer(() =>
              Deferred.succeed(closing, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
              ),
            ),
          ),
          Plugin.interactions(
            first,
            first.of({
              "versioned-button": () =>
                Effect.succeed(firstForm.open({ metadata: "old" })),
              "versioned-form": () =>
                Effect.sync(() => {
                  calls.push("old")
                  return ChatInteraction.close
                }),
            }),
          ),
        ),
      }).pipe(Effect.provideService(Chat.Chat, chat))
      const router = yield* Layer.build(
        Interactions.layer({
          connection: {
            name: "discord",
            owners: () => owners,
            current: () => true,
            channels: () => [],
            rename: () => undefined,
            format: Format.of("discord"),
          },
          plugins: Effect.succeed(host),
          commands,
          native,
          once: Once.make(defaults.onceWait),
        }),
      ).pipe(Effect.provideService(Chat.Chat, chat))
      const handler = Context.get(router, ChatInteraction.Handler)
      const posted = yield* chat.post(thread, {
        markdown: "Versioned controls",
        actions: [button.of("open")],
      })
      const click = yield* fixture.click(posted.id, button.id, {
        userId: "owner",
      })
      const opened = yield* handler.click(click)
      if (opened._tag !== "OpenModal") return yield* Effect.die("no modal")
      const stale = yield* fixture.submit(click, opened, { text: "stale" })
      const prepared = yield* host.prepare({
        build: [
          {
            name: "fixture",
            plugin: Plugin.make(
              Plugin.interactions(
                next,
                next.of({
                  "versioned-button": () =>
                    Effect.succeed(nextForm.open({ metadata: "new" })),
                  "versioned-form": () =>
                    Effect.sync(() => {
                      calls.push("new")
                      return ChatInteraction.close
                    }),
                }),
              ),
            ),
          },
        ],
        remove: [],
        reason: "removed",
        failures: "refuse",
        trial: false,
      })
      expect(prepared.failed).toEqual([])
      const swapping = yield* prepared.swap.pipe(Effect.forkScoped)
      yield* Deferred.await(closing)
      expect(host.active("fixture")).toBe(false)
      const pending = yield* handler.click(click).pipe(Effect.forkScoped)
      yield* Effect.yieldNow
      owners = []
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(swapping)
      expect(yield* Fiber.join(pending)).toEqual(ChatInteraction.ack)
      owners = ["owner"]
      expect(yield* handler.submit(stale)).toEqual(ChatInteraction.close)
      expect(calls).toEqual([])
      const fresh = yield* handler.click(click)
      if (fresh._tag !== "OpenModal") return yield* Effect.die("no new modal")
      const submit = yield* fixture.submit(click, fresh, { text: "fresh" })
      yield* handler.submit(submit)
      expect(calls).toEqual(["new"])
      const removed = yield* host.prepare({
        build: [],
        remove: ["fixture"],
        reason: "safe",
        failures: "refuse",
        trial: false,
      })
      yield* removed.swap
      expect(yield* handler.click(click)).toEqual(ChatInteraction.ack)
      expect(yield* handler.submit(submit)).toEqual(ChatInteraction.close)
      expect(calls).toEqual(["new"])
    }).pipe(
      Effect.scoped,
      Effect.provide([NodeServices.layer, FetchHttpClient.layer]),
    ),
  )
})
