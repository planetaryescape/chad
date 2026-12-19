import * as Cloudflare from "@alchemy.run/cloudflare/Workers"
import { DurableObjectPool } from "@alchemy.run/effect-cluster/Cloudflare"
import { Effect } from "effect"
import * as Agent from "clanka/Agent"
import {
  SessionEntity,
  handlers as sessionHandlers,
} from "./cloud-src/entities/Session.ts"
import {
  TimerEntity,
  handlers as timerHandlers,
} from "./cloud-src/entities/Timer.ts"
import {
  DirectoryEntity,
  handlers as directoryHandlers,
} from "./cloud-src/entities/Directory.ts"
import { makePool } from "./cloud-src/entities/Infrastructure.ts"

const pool = DurableObjectPool("LatestProof")
const session = SessionEntity.make(
  { main: import.meta.url, handler: "session", concurrency: 1 },
  Effect.succeed(sessionHandlers).pipe(Effect.provide(pool)),
)
const timer = TimerEntity.make(
  { main: import.meta.url, handler: "timer", concurrency: 1 },
  Effect.succeed(timerHandlers).pipe(Effect.provide(pool)),
)
const directory = DirectoryEntity.make(
  { main: import.meta.url, handler: "directory", concurrency: 1 },
  Effect.succeed(directoryHandlers).pipe(Effect.provide(pool)),
)

console.log(
  JSON.stringify({
    cloudflareWorker: typeof Cloudflare.Worker,
    durableObjectPool: typeof DurableObjectPool,
    effectRuntime: Effect.runSync(Effect.succeed("ok")),
    nativeAgent: typeof Agent.make,
    session: typeof session,
    timer: typeof timer,
    directory: typeof directory,
    makePool: typeof makePool,
  }),
)
