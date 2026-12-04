import { FailureReason, Filters, Page } from "#domain/note"
import { Query } from "@effect/ui"
import { Effect, Layer } from "effect"
import { Notes } from "../notes/notes.ts"

export class ListNotes extends Query.Service<ListNotes>()("chad-ui/ListNotes", {
  args: Filters,
  success: Page,
  error: FailureReason,
  staleTime: "Infinity",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const notes = yield* Notes
      return (input) =>
        notes.list(input).pipe(Effect.mapError((error) => error.reason))
    }),
  ).pipe(Layer.provide(Notes.layer))
}
