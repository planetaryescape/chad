import { Context, Effect, Layer } from "effect"
import { Plugins } from "../daemon/Plugins.ts"
import type { CloudError } from "./Protocol.ts"

export class Readiness extends Context.Service<
  Readiness,
  {
    readonly current: Effect.Effect<ReadonlyArray<string>, CloudError>
  }
>()("chad/executor/Readiness") {}

export const fromPlugins = (cloudSafe: ReadonlySet<string>) =>
  Layer.effect(
    Readiness,
    Effect.gen(function* () {
      const plugins = yield* Plugins
      return Readiness.of({
        current: Effect.gen(function* () {
          yield* plugins.ready
          return plugins
            .status()
            .map((plugin) => plugin.name)
            .filter((name) => cloudSafe.has(name) && plugins.active(name))
        }),
      })
    }),
  )
