import { memoryMutationFailureText } from "#domain/memory"
import { Note, Operation } from "#domain/note"
import { ListNotes } from "#queries/list-notes"
import { GetMemory } from "#queries/memory"
import { Command, Component } from "@effect/ui"
import { Effect, Layer, Schema } from "effect"
import { MemoryClient } from "../memory/client.ts"
import { Notes } from "./notes.ts"
import { Message } from "./panel-state.ts"

export const RefreshNotes = Command.make("RefreshNotes", { args: {} }, () =>
  ListNotes.invalidate().pipe(Effect.as(Component.noop)),
)

export const RefreshNotesMemory = Command.make(
  "RefreshNotesMemory",
  { args: {} },
  () => GetMemory.invalidate().pipe(Effect.as(Component.noop)),
)

export const ScheduleNotesMemoryPoll = Command.make(
  "ScheduleNotesMemoryPoll",
  { args: { seq: Schema.Natural } },
  ({ seq }) =>
    Effect.sleep("2 seconds").pipe(
      Effect.as(Message.PolledMemorySync({ seq })),
    ),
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

export class SyncNoteToMemory extends Command.Service<SyncNoteToMemory>()(
  "chad-ui/SyncNoteToMemory",
  {
    args: { noteId: Note.fields.id },
    success: Message,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* MemoryClient
      return ({ noteId }) =>
        client.syncNote(noteId).pipe(
          Effect.match({
            onSuccess: (ack) => Message.SyncedNoteToMemory({ noteId, ack }),
            onFailure: (error) =>
              Message.FailedMemorySync({
                message: memoryMutationFailureText(error),
              }),
          }),
        )
    }),
  ).pipe(Layer.provide(MemoryClient.layer))
}

export class UnsyncNoteFromMemory extends Command.Service<UnsyncNoteFromMemory>()(
  "chad-ui/UnsyncNoteFromMemory",
  {
    args: { noteId: Note.fields.id },
    success: Message,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* MemoryClient
      return ({ noteId }) =>
        client.unsyncNote(noteId).pipe(
          Effect.match({
            onSuccess: (ack) => Message.UnsyncedNoteFromMemory({ noteId, ack }),
            onFailure: (error) =>
              Message.FailedMemorySync({
                message: memoryMutationFailureText(error),
              }),
          }),
        )
    }),
  ).pipe(Layer.provide(MemoryClient.layer))
}
