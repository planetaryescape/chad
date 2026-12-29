import { defineNativeView } from "effect-swiftui"
import { defineNativeService } from "effect-swiftui/service"
import { Effect, Schema } from "effect"
import type { Store } from "./domain"
import { preserveProjection } from "./sync"
import type { NoteRow, Reminder } from "./view"

export const Root = <Event>() =>
  defineNativeView<
    {
      reminders: ReadonlyArray<Reminder>
      completed: ReadonlyArray<Reminder>
      notes: ReadonlyArray<NoteRow>
      error: string
      loaded: boolean
      canReloadVoice: boolean
      captureRetry: number
    },
    Event
  >("Root")

export const StoreBridge = defineNativeView<
  Record<string, never>,
  { json: string }
>("StoreBridge")

export interface SaveStoreInput {
  readonly json: string
  readonly expectedJson: string
  readonly saveId: number
  /** Previous device contents displaced by a cloud projection, saved first. */
  readonly recovery?: Store
  readonly voice?: {
    readonly id: string
    readonly kind: "reminder" | "note" | "append"
  }
}

export interface SaveStoreOutput {
  readonly saved: true
  readonly saveId: number
  readonly captures: ReadonlyArray<CaptureReference>
}

export interface CaptureReference {
  readonly id: string
  readonly kind: "reminder" | "note" | "append"
  readonly outcome?: "saved" | "conflict"
}

export class MobileNativeFailure extends Schema.TaggedError<MobileNativeFailure>()(
  "MobileNativeFailure",
  {
    operation: Schema.Literals(["save", "ack", "read"]),
    category: Schema.Literals(["bridge", "invalid-response"]),
    message: Schema.String,
  },
) {}

const nativeSaveStore = defineNativeService<SaveStoreInput, unknown>(
  "SaveStore",
)

export const saveStore = Effect.fn("Mobile.saveStore")(function* (
  input: SaveStoreInput,
) {
  const { recovery, ...save } = input
  if (recovery !== undefined)
    yield* preserveProjection(recovery).pipe(
      Effect.mapError(
        (failure) =>
          new MobileNativeFailure({
            operation: "save",
            category: "bridge",
            message: failure.message,
          }),
      ),
    )
  const response = yield* nativeSaveStore(save).pipe(
    Effect.mapError(
      () =>
        new MobileNativeFailure({
          operation: "save",
          category: "bridge",
          message: "The save could not be completed.",
        }),
    ),
  )
  return yield* Schema.decodeUnknownEffect(
    Schema.Struct({
      saved: Schema.Literal(true),
      saveId: Schema.Literal(input.saveId),
      captures: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          kind: Schema.Literals(["reminder", "note", "append"]),
          outcome: Schema.optionalKey(Schema.Literals(["saved", "conflict"])),
        }),
      ),
    }),
  )(response).pipe(
    Effect.mapError(
      () =>
        new MobileNativeFailure({
          operation: "save",
          category: "invalid-response",
          message: "The save response could not be verified.",
        }),
    ),
  )
})

const nativeAcknowledgeCaptures = defineNativeService<
  { readonly captures: ReadonlyArray<CaptureReference> },
  unknown
>("AcknowledgeCaptures")

export const acknowledgeCaptures = Effect.fn("Mobile.acknowledgeCaptures")(
  function* (input: { readonly captures: ReadonlyArray<CaptureReference> }) {
    const response = yield* nativeAcknowledgeCaptures(input).pipe(
      Effect.mapError(
        () =>
          new MobileNativeFailure({
            operation: "ack",
            category: "bridge",
            message: "The capture inbox could not be cleared.",
          }),
      ),
    )
    return yield* Schema.decodeUnknownEffect(
      Schema.Struct({ acknowledged: Schema.Literal(true) }),
    )(response).pipe(
      Effect.mapError(
        () =>
          new MobileNativeFailure({
            operation: "ack",
            category: "invalid-response",
            message: "The capture acknowledgment could not be verified.",
          }),
      ),
    )
  },
)

const nativeReadStore = defineNativeService<Record<string, never>, unknown>(
  "ReadStore",
)

export const readStore = Effect.fn("Mobile.readStore")(function* () {
  const response = yield* nativeReadStore({}).pipe(
    Effect.mapError(
      () =>
        new MobileNativeFailure({
          operation: "read",
          category: "bridge",
          message: "Saved data could not be read.",
        }),
    ),
  )
  return yield* Schema.decodeUnknownEffect(
    Schema.Struct({ json: Schema.String }),
  )(response).pipe(
    Effect.mapError(
      () =>
        new MobileNativeFailure({
          operation: "read",
          category: "invalid-response",
          message: "The saved data response could not be verified.",
        }),
    ),
  )
})
