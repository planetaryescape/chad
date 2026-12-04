import { Note, Operation } from "#domain/note"
import { ListNotes } from "#queries/list-notes"
import { Command, Component } from "@effect/ui"
import { Effect, Layer } from "effect"
import { Notes } from "./notes.ts"
import { Message } from "./panel-state.ts"

export const RefreshNotes = Command.make("RefreshNotes", { args: {} }, () =>
  ListNotes.invalidate().pipe(Effect.as(Component.noop)),
)
export class LoadNote extends Command.Service<LoadNote>()("chad-ui/LoadNote", {
  args: { id: Note.fields.id },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const notes = yield* Notes
      return ({ id }) =>
        notes.get(id).pipe(
          Effect.match({
            onSuccess: (note) => Message.LoadedNote({ id, note }),
            onFailure: (error) =>
              Message.FailedLoad({ id, reason: error.reason }),
          }),
        )
    }),
  ).pipe(Layer.provide(Notes.layer))
}
export class MutateNotes extends Command.Service<MutateNotes>()(
  "chad-ui/MutateNotes",
  {
    args: { operation: Operation },
    success: Message,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const notes = yield* Notes
      return ({ operation }) =>
        notes.mutate(operation).pipe(
          Effect.match({
            onSuccess: (note) => Message.SavedNote({ note }),
            onFailure: (error) => Message.FailedSave({ reason: error.reason }),
          }),
        )
    }),
  ).pipe(Layer.provide(Notes.layer))
}
