import { FailureReason, Filters, Page } from "#domain/note"
import { Query } from "@effect/ui"
import { Effect, Layer } from "effect"
import { Notes } from "../notes/notes.ts"
import { refreshPolicy } from "../lifecycle/refresh.ts"

export class ListNotes extends Query.Service<ListNotes>()("chad-ui/ListNotes", {
  args: Filters,
  success: Page,
  error: FailureReason,
  ...refreshPolicy,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const notes = yield* Notes
      return (input) =>
        notes.list(input).pipe(Effect.mapError((error) => error.reason))
    }),
  ).pipe(Layer.provide(Notes.layer))
}
