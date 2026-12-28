import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Cluster from "@alchemy.run/effect-cluster"
import * as Alchemy from "alchemy"
import { Effect, Layer } from "effect"
import { PublicWorker } from "./alchemy.run.ts"
import { makePool } from "./src/entities/Infrastructure.ts"

export const clientRelease = Effect.fn("ChadCloud.clientRelease")(function* () {
  const database = yield* Cloudflare.D1.Database.ref("WorkspaceDatabase")
  const recordings = yield* Cloudflare.Worker.ref("RecordingApi")
  const pool = yield* makePool(database)
  const api = yield* PublicWorker(database, pool, recordings)
  return {
    apiUrl: api.url,
    apiWorkerName: api.workerName,
    databaseName: database.databaseName,
    poolWorkerName: pool.workerName,
    recordingsUrl: recordings.url,
    recordingsWorkerName: recordings.workerName,
  }
})()

export default Alchemy.Stack(
  "ChadCloud",
  {
    providers: Layer.mergeAll(Cloudflare.providers(), Cluster.providers()),
    state: Alchemy.localState(),
  },
  clientRelease,
)
