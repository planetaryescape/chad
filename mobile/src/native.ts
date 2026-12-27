import { defineNativeView } from "effect-swiftui"
import { defineNativeService } from "effect-swiftui/service"
import { Effect, Schema } from "effect"
import type { NoteRow, Reminder } from "./view"

export const Root = <Event>() =>
  defineNativeView<
    {
      reminders: ReadonlyArray<Reminder>
      completed: ReadonlyArray<Reminder>
      notes: ReadonlyArray<NoteRow>
      error: string
      loaded: boolean
    },
    Event
  >("Root")

export const StoreBridge = defineNativeView<
  Record<string, never>,
  { json: string }
>("StoreBridge")

export interface SaveStoreInput {
  readonly json: string
  readonly saveId: number
}

export interface SaveStoreOutput {
  readonly saved: true
  readonly saveId: number
  readonly captureIds: ReadonlyArray<string>
}

const nativeSaveStore = defineNativeService<SaveStoreInput, unknown>(
  "SaveStore",
)

export const saveStore = Effect.fn("Mobile.saveStore")(function* (
  input: SaveStoreInput,
) {
  const response = yield* nativeSaveStore(input)
  return yield* Schema.decodeUnknownEffect(
    Schema.Struct({
      saved: Schema.Literal(true),
      saveId: Schema.Literal(input.saveId),
      captureIds: Schema.Array(Schema.String),
    }),
  )(response)
})

const nativeAcknowledgeCaptures = defineNativeService<
  { readonly ids: ReadonlyArray<string> },
  unknown
>("AcknowledgeCaptures")

export const acknowledgeCaptures = Effect.fn("Mobile.acknowledgeCaptures")(
  function* (input: { readonly ids: ReadonlyArray<string> }) {
    const response = yield* nativeAcknowledgeCaptures(input)
    return yield* Schema.decodeUnknownEffect(
      Schema.Struct({ acknowledged: Schema.Literal(true) }),
    )(response)
  },
)
