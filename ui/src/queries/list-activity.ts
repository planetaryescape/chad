import { ActivityCursor, ActivityPage } from "#domain/activity"
import { ReadFailure } from "#domain/projection"
import { Query } from "@effect/ui"
import { Effect, Schema } from "effect"
import { HttpClient } from "effect/http"
import { readProjection } from "./read-projection.ts"
import { refreshPolicy } from "../lifecycle/refresh.ts"

export class ListActivity extends Query.Service<ListActivity>()(
  "chad-ui/ListActivity",
  {
    args: { before: Schema.NullOr(ActivityCursor) },
    success: ActivityPage,
    error: ReadFailure,
    ...refreshPolicy,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient
      return ({ before }) => {
        const params = new URLSearchParams({ limit: "20" })
        if (before !== null) params.set("before", JSON.stringify(before))
        return readProjection(
          client,
          `/api/activity?${params}`,
          ActivityPage,
        ).pipe(Effect.mapError((error) => error.reason))
      }
    }),
  )
}
