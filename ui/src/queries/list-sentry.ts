import { ReadFailure } from "#domain/projection"
import { SentryPage } from "#domain/sentry"
import { Query } from "@effect/ui"
import { Effect, Schema } from "effect"
import { HttpClient } from "effect/http"
import { readProjection } from "./read-projection.ts"
import { refreshPolicy } from "../lifecycle/refresh.ts"

export class ListSentry extends Query.Service<ListSentry>()(
  "chad-ui/ListSentry",
  {
    args: { after: Schema.NullOr(Schema.String) },
    success: SentryPage,
    error: ReadFailure,
    ...refreshPolicy,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient
      return ({ after }) => {
        const params = new URLSearchParams({ limit: "20" })
        if (after !== null) params.set("after", after)
        return readProjection(client, `/api/sentry?${params}`, SentryPage).pipe(
          Effect.mapError((error) => error.reason),
        )
      }
    }),
  )
}
