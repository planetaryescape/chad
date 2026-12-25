import {
  AddMemoryInput,
  MemoryAction,
  memoryMutationFailureText,
} from "#domain/memory"
import { GetMemory } from "#queries/memory"
import { Command, Component } from "@effect/ui"
import { Effect, Layer, Schema } from "effect"
import { MemoryClient } from "./client.ts"
import { MemoryMessage } from "./panel-state.ts"

export const RefreshMemory = Command.make("RefreshMemory", { args: {} }, () =>
  GetMemory.invalidate().pipe(Effect.as(Component.noop)),
)

export const DebounceMemorySearch = Command.make(
  "DebounceMemorySearch",
  { args: { seq: Schema.Natural } },
  ({ seq }) =>
    Effect.sleep("200 millis").pipe(
      Effect.as(MemoryMessage.AppliedSearch({ seq })),
    ),
)

export const ScheduleMemoryPoll = Command.make(
  "ScheduleMemoryPoll",
  { args: { seq: Schema.Natural } },
  ({ seq }) =>
    Effect.sleep("2 seconds").pipe(
      Effect.as(MemoryMessage.PolledPending({ seq })),
    ),
)

export class AddMemoryCommand extends Command.Service<AddMemoryCommand>()(
  "chad-ui/AddMemoryCommand",
  {
    args: { input: AddMemoryInput },
    success: MemoryMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* MemoryClient
      return ({ input }) =>
        client.add(input).pipe(
          Effect.match({
            onSuccess: (ack) => MemoryMessage.AddedMemory({ ack }),
            onFailure: (error) =>
              MemoryMessage.FailedMutation({
                message: memoryMutationFailureText(error),
              }),
          }),
        )
    }),
  ).pipe(Layer.provide(MemoryClient.layer))
}

export class RunMemoryActionCommand extends Command.Service<RunMemoryActionCommand>()(
  "chad-ui/RunMemoryActionCommand",
  {
    args: { memoryId: Schema.String, action: MemoryAction },
    success: MemoryMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* MemoryClient
      return ({ memoryId, action }) =>
        client.action({ memoryId, action }).pipe(
          Effect.match({
            onSuccess: (ack) =>
              MemoryMessage.AppliedAction({ memoryId, action, ack }),
            onFailure: (error) =>
              MemoryMessage.FailedMutation({
                message: memoryMutationFailureText(error),
              }),
          }),
        )
    }),
  ).pipe(Layer.provide(MemoryClient.layer))
}
