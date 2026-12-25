import { MemorySnapshot } from "#domain/memory"
import { ReadFailure } from "#domain/projection"
import { Query } from "@effect/ui"
import { Effect } from "effect"
import { HttpClient } from "effect/http"
import { refreshPolicy } from "../lifecycle/refresh.ts"
import { readProjection } from "./read-projection.ts"

export class GetMemory extends Query.Service<GetMemory>()("chad-ui/GetMemory", {
  args: {},
  success: MemorySnapshot,
  error: ReadFailure,
  ...refreshPolicy,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient
      return () =>
        readProjection(client, "/api/memory", MemorySnapshot).pipe(
          Effect.mapError((error) => error.reason),
        )
    }),
  )
}
