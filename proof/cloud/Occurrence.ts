import * as Cluster from "@alchemy.run/effect-cluster"
import { DurableObjectPool } from "@alchemy.run/effect-cluster/Cloudflare"
import { InstanceStorage } from "@alchemy.run/effect-cluster/Host"
import { Effect, Option, Schema } from "effect"
import { Occurrences } from "./Protocol.ts"

export const Default = DurableObjectPool("ChadCompatibility")

export default class Occurrence extends Cluster.Entity<Occurrence>()(
  Occurrences,
  { main: import.meta.url },
  Effect.succeed(
    Effect.gen(function* () {
      const available = yield* Effect.serviceOption(InstanceStorage)
      if (Option.isNone(available)) {
        return yield* Effect.die(
          new Error("The cloud proof requires per-instance durable storage"),
        )
      }
      const storage = available.value
      const count = Effect.gen(function* () {
        const saved = yield* storage.get<unknown>("count")
        return yield* Schema.decodeUnknownEffect(Schema.Int)(saved ?? 0).pipe(
          Effect.orDie,
        )
      })
      return Occurrences.of({
        count: () => count,
        record: () =>
          storage.transaction(
            Effect.gen(function* () {
              const next = (yield* count) + 1
              yield* storage.put("count", next)
              return next
            }),
          ),
      })
    }),
  ).pipe(Effect.provide(Default)),
) {}
