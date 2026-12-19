import { join } from "node:path"
import type * as NodeServices from "@effect/platform-node/NodeServices"
import { CodexAuth } from "clanka/CodexAuth"
import { AntigravityAuth } from "clanka/AntigravityAuth"
import { DeviceCodeHandler } from "clanka/DeviceCodeHandler"
import { Context, Deferred, Effect, Layer, Option, Result } from "effect"
import type { HttpClient } from "effect/http"
import type { Socket } from "effect/socket"
import * as ModelSpec from "../ModelSpec.ts"
import * as TokenStore from "../TokenStore.ts"
import * as Repo from "../Repo.ts"
import * as SafeMode from "../SafeMode.ts"
import * as Settings from "../Settings.ts"
import * as Skills from "../Skills.ts"
import * as Timezone from "../Timezone.ts"
import * as Persona from "../daemon/Persona.ts"
import * as Login from "../daemon/Login.ts"
import * as AntigravityLogin from "../daemon/AntigravityLogin.ts"
import * as Model from "../daemon/Model.ts"
import * as Logger from "../daemon/Logger.ts"
import type * as Environment from "../daemon/Environment.ts"
import type * as Server from "../daemon/Server.ts"
import type { Volume } from "../daemon/Volume.ts"
import type { DaemonInputs } from "../daemon/runDaemon.ts"
import type { Config } from "./Config.ts"
import * as Native from "./Native.ts"
import * as Clanka from "./Clanka.ts"
import * as Readiness from "./Readiness.ts"
import * as Machine from "./Machine.ts"
import * as CloudState from "./CloudState.ts"
import * as Client from "./Client.ts"
import * as WireClient from "./WireClient.ts"
import * as Executor from "./Executor.ts"

export const run = Effect.fn("CloudExecutor.Runtime.run")(function* (options: {
  readonly config: Config
  readonly inputs: DaemonInputs
  readonly environment: Environment.Environment
  readonly volume: Volume
  readonly state: Server.State
  readonly world: Context.Context<
    | NodeServices.NodeServices
    | HttpClient.HttpClient
    | Socket.WebSocketConstructor
  >
}) {
  const { config, inputs, environment, volume, state, world } = options
  const tokens = yield* Layer.build(TokenStore.layer(volume.data)).pipe(
    Effect.provide(world),
  )
  const authentication = Context.merge(world, tokens)
  const login = yield* Login.make({
    timeout: inputs.timings.modelLogin,
    announce: () => Effect.undefined,
    loggedIn: Effect.void,
  }).pipe(Effect.provide(authentication))
  const antigravity = yield* AntigravityLogin.make({
    timeout: inputs.timings.modelLogin,
    listing: inputs.timings.modelTrial,
    signedIn: Effect.void,
  }).pipe(Effect.provide(authentication))
  const requirements = Context.mergeAll(
    authentication,
    Context.make(CodexAuth, login.auth),
    Context.make(AntigravityAuth, antigravity.auth),
    Context.make(DeviceCodeHandler, Login.otherLogins),
    Context.make(Login.Unattended, true),
    Context.make(ModelSpec.ClaudeRuntime, inputs.claude),
  )
  const settings = yield* Model.read(volume.data, environment).pipe(
    Effect.provide(world),
  )
  const models = Model.make({
    initial: settings,
    data: volume.data,
    inputs: environment,
    requirements,
    deadline: inputs.timings.modelTrial,
    changed: Effect.void,
  })
  yield* Deferred.succeed(state.account, {
    login,
    antigravity,
    models,
    model: () => {
      const current = models.settings()
      return {
        spec: Model.text(current),
        login: Result.isSuccess(current.main)
          ? Model.loginOf(current.main.success)
          : undefined,
      }
    },
    stored: (kind) =>
      TokenStore.stored(volume.data, kind).pipe(Effect.provide(world)),
  })
  const applied = yield* Repo.prepare(volume.repo, {
    starters: inputs.starters,
  }).pipe(Effect.option, Effect.provide(world))
  const tree = Option.isSome(applied) ? applied.value.directory : undefined
  const safe = yield* SafeMode.read(volume.data, environment.safeMode)
  const file = tree === undefined ? undefined : yield* Settings.read(tree)
  const parsed =
    file?._tag === "Text" ? Settings.lenient(file.text).file : Settings.empty
  const workspaceEnabled =
    (inputs.plugins?.some((entry) => entry.name === "todos") ?? false) &&
    !Settings.off(parsed, safe !== "off").has("todos")
  const persona = yield* Persona.read(safe === "off" ? tree : undefined)
  const bundled = yield* Skills.scan(inputs.skills)
  const repo = yield* Skills.scan(
    safe === "off" && tree !== undefined ? join(tree, "skills") : undefined,
  )
  const skills = Skills.provided({
    bundled,
    repo,
    bundledDirectory: inputs.skills ?? "",
    repoDirectory: volume.repo,
  })
  const zone = (yield* Timezone.read(volume.data, environment.tz)).zone
  const native = Native.layer(config, {
    volume,
    timezone: () => zone,
    skills,
    persona,
    safe: safe !== "off",
    workspaceEnabled,
    environment: environment.variables,
    secrets: [
      environment.openaiApiKey,
      ...[
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "GEMINI_API_KEY",
        "GOOGLE_API_KEY",
      ].map((name) => environment.variables[name]),
    ].filter((value): value is string => value !== undefined),
  }).pipe(
    Layer.provide([
      Layer.succeed(Model.Models, models),
      Layer.succeed(CodexAuth, login.auth),
      Layer.succeed(AntigravityAuth, antigravity.auth),
    ]),
  )
  const turns = Clanka.layer.pipe(Layer.provide(native))
  const machine = Machine.layer({
    directory: join(volume.data, "state/cloud-machines"),
    machineId: config.machineId,
  })
  const transport = WireClient.layer(config)
  const cloudState = CloudState.layer.pipe(Layer.provide([transport, machine]))
  const client = Client.adapter.pipe(Layer.provide([transport, cloudState]))
  const readiness = Layer.succeed(Readiness.Readiness, {
    current: Effect.succeed(workspaceEnabled ? ["todos"] : []),
  })
  state.phase = "ready"
  yield* Logger.event("boot.ready", "chad cloud executor is ready", {
    mode: "cloud",
  })
  return yield* Effect.gen(function* () {
    const executor = yield* Executor.Executor
    return yield* executor.run
  }).pipe(
    Effect.provide(
      Executor.layer.pipe(Layer.provide([client, machine, readiness, turns])),
    ),
    Effect.provideService(Login.Unattended, true),
    Effect.provide(world),
  )
})
