import { join } from "node:path"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import { AntigravityAuth } from "clanka/AntigravityAuth"
import { CodexAuth } from "clanka/CodexAuth"
import { DeviceCodeHandler } from "clanka/DeviceCodeHandler"
import {
  Context,
  Deferred,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Result,
} from "effect"
import { KeyValueStore } from "effect/persistence"
import { Socket } from "effect/socket"
import { expect, test } from "vitest"
import * as Messages from "../../src/Messages.ts"
import * as ModelSpec from "../../src/ModelSpec.ts"
import * as AntigravityLogin from "../../src/daemon/AntigravityLogin.ts"
import * as Login from "../../src/daemon/Login.ts"
import * as Model from "../../src/daemon/Model.ts"
import * as Server from "../../src/daemon/Server.ts"
import { start } from "../support/model.ts"
import { httpClient, webSocketConstructor } from "../support/http.ts"

const fixture = Effect.gen(function* () {
  const server = yield* Effect.acquireRelease(
    Effect.promise(() => start()),
    (server) => Effect.promise(() => server.close()),
  )
  const requests: Array<string> = []
  const world = yield* Layer.build(
    Layer.mergeAll(
      NodeFileSystem.layer,
      httpClient({ model: server.url, discord: server.url }, requests),
      KeyValueStore.layerMemory,
      webSocketConstructor(
        server.socket,
        Socket.layerWebSocketConstructorGlobal,
      ),
    ),
  )
  const login = yield* Login.make({
    timeout: Duration.seconds(10),
    announce: () => Effect.undefined,
    loggedIn: Effect.void,
  }).pipe(Effect.provide(world))
  const antigravity = yield* AntigravityLogin.make({
    timeout: Duration.seconds(10),
    listing: Duration.seconds(10),
    signedIn: Effect.void,
  }).pipe(Effect.provide(world))
  const requirements = Context.mergeAll(
    world,
    Context.make(CodexAuth, login.auth),
    Context.make(AntigravityAuth, antigravity.auth),
    Context.make(DeviceCodeHandler, Login.otherLogins),
  )
  const fs = Context.get(world, FileSystem.FileSystem)
  yield* fs.makeDirectory(join(process.cwd(), ".amp/in/orb-backup"), {
    recursive: true,
  })
  const data = yield* fs.makeTempDirectoryScoped({
    directory: join(process.cwd(), ".amp/in/orb-backup"),
    prefix: "model-mutation-guard-",
  })
  const inputs = {
    model: "openai-compat/original",
    openaiApiUrl: server.url,
    openaiApiKey: undefined,
  }
  yield* ModelSpec.write(join(data, "state/model"), inputs.model).pipe(
    Effect.provide(world),
  )
  const stored = ModelSpec.read(data, inputs).pipe(Effect.provide(world))
  const initial = yield* stored
  let changes = 0
  const models = Model.make({
    initial,
    data,
    inputs,
    requirements,
    deadline: Duration.seconds(10),
    changed: Effect.sync(() => {
      changes++
    }),
  })
  const account: Server.Account = {
    login,
    antigravity,
    models,
    model: () => {
      const main = models.settings().main
      return {
        spec: ModelSpec.text(models.settings()),
        login: Result.isSuccess(main)
          ? ModelSpec.loginOf(main.success)
          : undefined,
      }
    },
    stored: (kind) =>
      Context.get(world, KeyValueStore.KeyValueStore)
        .has(`${kind}.auth/token`)
        .pipe(Effect.orElseSucceed(() => false)),
  }
  return {
    models,
    initial,
    stored,
    server,
    requests,
    account,
    changes: () => changes,
  }
})

test("revoking authority during a real held trial leaves the volume and active generation unchanged, while an authorized change succeeds", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const { models, initial, stored, server, changes } = yield* fixture
      const held = server.holdChecks("candidate")
      let authorized = true
      const verify = Effect.sync(() => authorized)
      const changing = yield* models
        .change({ main: "openai-compat/candidate" }, Effect.void, verify)
        .pipe(Effect.result, Effect.forkChild)
      yield* Effect.promise(() => held.reached)
      authorized = false
      held.release()
      expect(yield* Fiber.join(changing)).toEqual(
        Result.fail(
          new ModelSpec.Unchanged({ text: Messages.commandNotOwner }),
        ),
      )
      expect(yield* stored).toEqual(initial)
      expect(models.settings()).toEqual(initial)
      expect(changes()).toBe(0)

      authorized = true
      yield* models.change(
        { main: "openai-compat/candidate" },
        Effect.void,
        verify,
      )
      expect(ModelSpec.text(yield* stored)).toBe("openai-compat/candidate")
      expect(ModelSpec.text(models.settings())).toBe("openai-compat/candidate")
      expect(models.settings().generation).toBe(initial.generation + 1)
      expect(changes()).toBe(1)
    }).pipe(Effect.scoped),
  )
})

test("a queued change rechecks authority after acquiring the semaphore and refuses before making its trial", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const { models, stored, server, changes } = yield* fixture
      const held = server.holdChecks("local")
      // An ordinary local caller holds the model semaphore in its trial.
      const local = yield* models
        .change({ main: "openai-compat/local" }, Effect.void)
        .pipe(Effect.forkChild)
      yield* Effect.promise(() => held.reached)
      let authorized = true
      const queued = yield* models
        .change(
          { main: "openai-compat/queued" },
          Effect.void,
          Effect.sync(() => authorized),
        )
        .pipe(Effect.result, Effect.forkChild({ startImmediately: true }))
      expect(queued.pollUnsafe()).toBeUndefined()
      authorized = false
      held.release()
      yield* Fiber.join(local)
      const afterLocal = models.settings()
      expect(yield* Fiber.join(queued)).toEqual(
        Result.fail(
          new ModelSpec.Unchanged({ text: Messages.commandNotOwner }),
        ),
      )
      expect(models.settings()).toEqual(afterLocal)
      expect(afterLocal.generation).toBe(1)
      expect(ModelSpec.text(yield* stored)).toBe("openai-compat/local")
      expect(server.checks()).toHaveLength(1)
      expect(changes()).toBe(1)
    }).pipe(Effect.scoped),
  )
})

test("cloud model commands start and join no device flow, while an executor-local login enables a later change", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const { account, server, requests, stored, initial, models } =
        yield* fixture
      const request = { main: "openai/gpt-6.1-sol" }
      const unattended = {
        unattended: { machineId: "executor-a", verify: Effect.succeed(true) },
      }
      const refused = yield* Server.modelCommand(
        account,
        request,
        "owner",
        unattended,
      ).pipe(Effect.result)
      expect(refused).toMatchObject({
        _tag: "Failure",
        failure: { text: expect.stringContaining("chad login") },
      })
      expect(server.deviceCodes()).toBe(0)
      expect(requests.some((url) => url.includes("/deviceauth/"))).toBe(false)
      expect(yield* stored).toEqual(initial)
      server.holdPolls()
      const prompt = yield* Deferred.make<Login.Prompt>()
      const loggingIn = yield* account.login
        .login((value) => Deferred.succeed(prompt, value).pipe(Effect.asVoid))
        .pipe(Effect.forkChild)
      const code = yield* Deferred.await(prompt)
      const pending = yield* Server.modelCommand(
        account,
        request,
        "owner",
        unattended,
      ).pipe(Effect.result)
      expect(pending).toEqual(refused)
      expect(JSON.stringify(pending)).not.toContain(code.code)
      expect(JSON.stringify(pending)).not.toContain(code.verifyUrl)
      expect(server.deviceCodes()).toBe(1)
      expect(account.login.pending()).toBe(true)
      server.approve()
      yield* Fiber.join(loggingIn)
      const changed = yield* Server.modelCommand(
        account,
        request,
        "owner",
        unattended,
      )
      expect(changed).toContain("openai/gpt-6.1-sol")
      expect(ModelSpec.text(yield* stored)).toBe("openai/gpt-6.1-sol")
      expect(models.settings().generation).toBe(1)
      expect(server.deviceCodes()).toBe(1)
    }).pipe(Effect.scoped),
  )
})
