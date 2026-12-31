import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient"
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { Config, Effect, Layer, Option, Redacted } from "effect"
import * as Runtime from "./cloud-connectors/Runtime.ts"
import * as ShardStore from "./cloud-connectors/ShardStore.ts"
import * as Discord from "./daemon/Discord.ts"
import * as Logger from "./daemon/Logger.ts"
import { scrubValues } from "./daemon/Once.ts"
import * as Messages from "./Messages.ts"

const program = Effect.gen(function* () {
  const path = yield* Config.String("CHAD_CONNECTOR_CONFIG")
  const botToken = yield* Config.Redacted("CHAD_CONNECTOR_BOT_TOKEN").pipe(
    Config.option,
  )
  const settings = yield* Runtime.load(path, Option.getOrUndefined(botToken))
  return yield* Runtime.run({
    settings,
    platform: (connection) =>
      Discord.layerWithState(
        connection,
        ShardStore.shardStateLayer(settings.workspaceId, connection.name).pipe(
          Layer.orDie,
        ),
        { catchUp: false },
      ),
  }).pipe(
    Effect.provideService(Logger.Scrub, (text) =>
      scrubValues(text, [
        Redacted.value(settings.token),
        Redacted.value(settings.botToken),
      ]),
    ),
  )
}).pipe(
  Effect.scoped,
  Effect.provide([
    NodeServices.layer,
    NodeHttpClient.layerUndici,
    NodeSocket.layerWebSocketConstructor,
    Logger.layer({
      level: "Info",
      file: { write: () => {}, open: () => {} },
    }),
  ]),
  Effect.tapCause(() => Effect.logError(Messages.connectorFailed)),
)

NodeRuntime.runMain(program, { disableErrorReporting: true })
