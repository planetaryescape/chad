import { Effect, Layer } from "effect"
import * as Client from "./Client.ts"
import * as Config from "./Config.ts"
import * as Executor from "./Executor.ts"
import * as Machine from "./Machine.ts"
import * as CloudState from "./CloudState.ts"
import * as WireClient from "./WireClient.ts"

export const runConfigured = Effect.fn("CloudExecutor.runConfigured")(
  function* (
    variables: Readonly<Record<string, string | undefined>>,
    directory: string,
  ) {
    const config = yield* Config.load(variables, directory)
    if (config === undefined) return
    const machine = Machine.layer({ directory, machineId: config.machineId })
    const transport = WireClient.layer(config)
    const state = CloudState.layer.pipe(Layer.provide([machine, transport]))
    const client = Client.adapter.pipe(Layer.provide([transport, state]))
    return yield* Effect.service(Executor.Executor).pipe(
      Effect.flatMap((executor) => executor.run),
      Effect.provide(Executor.layer.pipe(Layer.provide([client, machine]))),
    )
  },
)
