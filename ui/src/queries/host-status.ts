import { HostStatus } from "#domain/host"
import { ReadFailure } from "#domain/projection"
import { Query } from "@effect/ui"
import { Effect } from "effect"
import { HttpClient } from "effect/http"
import { readProjection } from "./read-projection.ts"
import { refreshPolicy } from "../lifecycle/refresh.ts"

export class GetHostStatus extends Query.Service<GetHostStatus>()(
  "chad-ui/GetHostStatus",
  { args: {}, success: HostStatus, error: ReadFailure, ...refreshPolicy },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient
      return () =>
        readProjection(client, "/api/host", HostStatus).pipe(
          Effect.mapError((error) => error.reason),
        )
    }),
  )
}
