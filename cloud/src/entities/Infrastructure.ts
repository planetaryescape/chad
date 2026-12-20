import * as Cloudflare from "@alchemy.run/cloudflare/Workers"
import { DurableObjectPool } from "@alchemy.run/effect-cluster/Cloudflare"
import type { Database } from "@alchemy.run/cloudflare/D1/Database"
import { Random } from "alchemy/Random"
import { workerObservability } from "../observability/Policy.ts"
import { Effect, Layer } from "effect"
import { D1ExecutionStore } from "../execution/D1Store.ts"
import { executionRuntimeLive } from "../execution/Runtime.ts"
import { sessionsD1Layer } from "../execution/SessionsD1.ts"
import { D1Binding } from "../storage/D1.ts"
import { handlers as sessionHandlers, SessionEntity } from "./Session.ts"
import { handlers as timerHandlers, TimerEntity } from "./Timer.ts"
import * as DispatchD1 from "./TimerDispatchD1.ts"
import { DirectoryEntity, handlers as directoryHandlers } from "./Directory.ts"
import { layer as admissionD1 } from "../connections/AdmissionD1.ts"
import { layer as pluginTurnsLayer } from "../connections/PluginTurns.ts"
import { layer as connectionStoreLayer } from "../persistence/ConnectionStore.ts"
import { layer as authorityLayer } from "./TimerAuthorityD1.ts"
import { layer as timerImportLayer } from "./TimerImportD1.ts"
import { continuationD1Layer } from "../connections/Commands.ts"

export const Default = DurableObjectPool("ChadCloud")

export const DirectoryLive = DirectoryEntity.make(
  { main: import.meta.url, handler: "DirectoryLive", concurrency: 1 },
  Effect.succeed(directoryHandlers).pipe(Effect.provide(Default)),
)

const bindings = Layer.merge(
  Layer.effect(
    D1Binding,
    Effect.promise(async () => (await import("cloudflare:workers")).env.DB),
  ),
  executionRuntimeLive,
)
const store = D1ExecutionStore.layer.pipe(Layer.provide(bindings))
const localSessions = sessionsD1Layer.pipe(Layer.provide(store))
const connections = connectionStoreLayer.pipe(Layer.provide(bindings))
const turns = pluginTurnsLayer.pipe(
  Layer.provide(Layer.mergeAll(store, connections, localSessions, bindings)),
)
export const TimerAuthorityLive = authorityLayer.pipe(
  Layer.provide(
    Layer.mergeAll(
      store,
      connections,
      turns,
      bindings,
      timerImportLayer.pipe(Layer.provide(bindings)),
    ),
  ),
)

export const TimerLive = TimerEntity.make(
  { main: import.meta.url, handler: "TimerLive", concurrency: 1 },
  Effect.succeed(
    timerHandlers.pipe(
      Effect.provide(
        DispatchD1.layer.pipe(
          Layer.provide(Layer.merge(store, TimerAuthorityLive)),
        ),
      ),
      Effect.provide(timerImportLayer.pipe(Layer.provide(bindings))),
    ),
  ).pipe(Effect.provide(Default)),
)

export const SessionLive = SessionEntity.make(
  { main: import.meta.url, handler: "SessionLive", concurrency: 1 },
  Effect.succeed(
    sessionHandlers.pipe(
      Effect.provide(
        Layer.mergeAll(
          sessionsD1Layer.pipe(Layer.provide(store)),
          admissionD1.pipe(Layer.provide(bindings)),
          continuationD1Layer.pipe(
            Layer.provide(Layer.mergeAll(turns, bindings)),
          ),
        ),
      ),
    ),
  ).pipe(Effect.provide(Default)),
)

export const gatewayToken = Effect.map(
  Random("ChadCloudGatewayToken", { bytes: 32 }),
  (random) => random.text,
)

export const makePool = Effect.fn("ChadCloud.makePool")(function* (
  database: Database,
) {
  yield* Effect.void.pipe(
    Effect.provide(Layer.mergeAll(TimerLive, SessionLive, DirectoryLive)),
  )
  const worker = yield* Cloudflare.Worker("ChadCloudPool", {})
  yield* worker.bind`ApplicationDatabase`({
    bindings: [{ type: "d1", name: "DB", databaseId: database.databaseId }],
  })
  worker.Props = {
    ...worker.Props,
    observability: workerObservability,
    workersDev: { enabled: false, previewsEnabled: false },
  }
  return worker
})
