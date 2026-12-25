import { Effect, Layer, Schedule, Schema } from "effect"
import { Tool, Toolkit } from "effect/ai"
import * as Plugin from "../../Plugin.ts"
import { server } from "./Http.ts"
import { sampleIntervalMs, Status } from "./model.ts"
import { HostReader } from "./reader.ts"
import { HostResources } from "./resources.ts"

const tools = Toolkit.make(
  Tool.make("hostStatus", {
    description:
      "Read host metrics from explicitly mounted non-secret metric files and the configured data volume. Missing host metrics are unavailable, not container measurements. Reports freshness and sustained pressure; never kills processes, cleans files, tunes the host, or posts notifications.",
    parameters: Schema.Struct({
      refresh: Schema.optionalKey(Schema.Boolean).annotate({
        description:
          "Collect if at least one sampling interval has elapsed. Defaults to true. False returns the cached status, including its freshness.",
      }),
    }),
    success: Status,
  }),
)

const handlers = tools.toLayer(
  Effect.gen(function* () {
    const resources = yield* HostResources
    return tools.of({
      hostStatus: Effect.fn("hostStatus")(function* ({ refresh }) {
        if (refresh !== false) yield* resources.sample
        return yield* resources.status
      }),
    })
  }),
)

const statusStoreKey = "host-status/latest/v1"

export default Plugin.make(
  Layer.mergeAll(
    Plugin.toolkit(tools).pipe(Layer.provide(handlers)),
    Plugin.background(server),
    Plugin.background(
      Effect.gen(function* () {
        const resources = yield* HostResources
        const { store } = yield* Plugin.PluginContext
        if (!resources.sampling) return
        yield* Effect.gen(function* () {
          yield* resources.sample
          const status = yield* resources.status
          yield* store
            .set(statusStoreKey, JSON.stringify(status))
            .pipe(Effect.ignore)
        }).pipe(Effect.repeat(Schedule.spaced(sampleIntervalMs)))
      }),
    ),
  ).pipe(Layer.provide(HostResources.layer), Layer.provide(HostReader.layer)),
)
