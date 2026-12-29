import { Query } from "@effect/ui"
import { Clock, Effect, Layer, Schema } from "effect"
import { refreshPolicy } from "../lifecycle/refresh.ts"
import { Workers } from "./client.ts"
import { MachinePage, WorkersError } from "./domain.ts"

/** Timestamp the registry read so retained observations cannot enable writes indefinitely. */
export const RegistrySnapshot = Schema.Struct({
  page: MachinePage,
  readAt: Schema.Number,
})

/** Active pages poll; inactive dashboard sections retain their last result. */
export class ListWorkers extends Query.Service<ListWorkers>()(
  "chad-ui/ListWorkers",
  {
    args: { after: Schema.NullOr(Schema.String) },
    success: RegistrySnapshot,
    error: WorkersError,
    ...refreshPolicy,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const workers = yield* Workers
      return Effect.fnUntraced(function* ({
        after,
      }: {
        readonly after: string | null
      }) {
        const page = yield* workers.list({ after, limit: 20 })
        return { page, readAt: yield* Clock.currentTimeMillis }
      })
    }),
  ).pipe(Layer.provide(Workers.layer))
}
