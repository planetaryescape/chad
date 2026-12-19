import { Effect, Option, Schema } from "effect"
import { ExecutionError } from "./Errors.js"
import * as P from "./Protocol.js"

export const SnapshotState = Schema.Struct({
  ...P.SessionContext.fields,
  nativeState: Schema.optionalKey(Schema.Json),
  reset: Schema.optionalKey(P.ResetContext),
  turnId: Schema.NullOr(P.TurnId),
  promptHeld: Schema.Boolean,
  resumed: Schema.Boolean,
  usage: P.Usage,
  historyLength: Schema.optionalKey(P.Sequence),
  generation: Schema.optionalKey(Schema.String),
  pendingReplacement: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        replacementId: P.OperationId,
        nextChunk: P.Sequence,
        historyLength: P.Sequence,
      }),
    ),
  ),
})
export type SnapshotState = typeof SnapshotState.Type
export const NativeTaskFields = Schema.Struct({
  tasks: Schema.Array(
    Schema.Struct({
      id: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
      kind: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
    }),
  ).check(Schema.isMaxLength(1024)),
  taskRevision: P.Sequence,
  producerIncarnation: P.IncarnationId,
})
export const NativeObject = Schema.Record(Schema.String, Schema.Json)

const mergeNativeState = (
  previous: Schema.Json | undefined,
  incoming: Schema.Json,
): Schema.Json => {
  const current = Schema.decodeUnknownOption(NativeTaskFields)(previous)
  if (Option.isNone(current)) return incoming
  const next = Schema.decodeUnknownOption(NativeTaskFields)(incoming)
  if (
    Option.isSome(next) &&
    next.value.producerIncarnation === current.value.producerIncarnation &&
    next.value.taskRevision > current.value.taskRevision
  )
    return incoming
  const object = Schema.decodeUnknownOption(NativeObject)(incoming)
  if (Option.isNone(object)) return previous ?? incoming
  return { ...object.value, ...current.value }
}
export interface HistoryChange {
  readonly _tag: "Append" | "Replace"
  readonly firstSequence: number
  readonly messages: ReadonlyArray<Schema.Json>
  readonly generation: string
}

export const emptyUsage = P.Usage.make({
  inputTokens: 0,
  outputTokens: 0,
  costUsd: null,
  cacheRead: 0,
  cacheWrite: 0,
  contextTokens: 0,
})

export const initialSnapshot = (
  context: P.SessionContext = {
    history: [],
    environment: null,
    system: null,
  },
): SnapshotState => ({
  ...context,
  turnId: null,
  promptHeld: false,
  resumed: false,
  usage: emptyUsage,
})

export const reduceSnapshot = Effect.fn("Execution.reduceSnapshot")(function* (
  previous: SnapshotState,
  events: ReadonlyArray<P.ExecutionEvent>,
) {
  let state = previous
  const historyChanges: Array<HistoryChange> = []
  for (const event of events) {
    switch (event._tag) {
      case "History": {
        const mutation = Schema.decodeUnknownOption(P.HistoryMutation)(
          event.message,
        )
        if (Option.isSome(mutation)) {
          if (mutation.value._tag === "HistoryReplacementChunk") {
            const chunk = mutation.value
            const generation = `replacement:${chunk.replacementId}`
            const currentGeneration = state.generation ?? "initial"
            const pending = state.pendingReplacement ?? null
            if (chunk.chunk === 0) {
              if (pending !== null || generation === currentGeneration) {
                return yield* new ExecutionError({ reason: "RequestConflict" })
              }
            } else if (
              pending === null ||
              pending.replacementId !== chunk.replacementId ||
              pending.nextChunk !== chunk.chunk
            ) {
              return yield* new ExecutionError({ reason: "SequenceConflict" })
            }
            const firstSequence = pending?.historyLength ?? 0
            const historyLength = firstSequence + chunk.messages.length
            historyChanges.push({
              _tag: chunk.chunk === 0 ? "Replace" : "Append",
              generation,
              firstSequence,
              messages: chunk.messages,
            })
            if (chunk.final) {
              historyChanges.push({
                _tag: "Replace",
                generation: currentGeneration,
                firstSequence: 0,
                messages: [],
              })
              state = {
                ...state,
                generation,
                history: [],
                historyLength,
                environment: chunk.environment,
                promptHeld: true,
                pendingReplacement: null,
              }
            } else {
              state = {
                ...state,
                pendingReplacement: {
                  replacementId: chunk.replacementId,
                  nextChunk: chunk.chunk + 1,
                  historyLength,
                },
              }
            }
            break
          }
          if (
            state.pendingReplacement !== null &&
            state.pendingReplacement !== undefined
          ) {
            return yield* new ExecutionError({ reason: "InvalidTransition" })
          }
          const replace = mutation.value._tag === "HistoryReplaced"
          const firstSequence = replace
            ? 0
            : (state.historyLength ?? state.history.length)
          historyChanges.push({
            _tag: replace ? "Replace" : "Append",
            generation: state.generation ?? "initial",
            firstSequence,
            messages: mutation.value.messages,
          })
          state = {
            ...state,
            history: [],
            historyLength: firstSequence + mutation.value.messages.length,
            environment: mutation.value.environment,
            promptHeld: true,
          }
        } else {
          if (state.pendingReplacement != null)
            return yield* new ExecutionError({ reason: "InvalidTransition" })
          const malformed = Schema.decodeUnknownOption(
            Schema.Struct({
              _tag: Schema.Literals([
                "HistoryAppended",
                "HistoryReplaced",
                "HistoryReplacementChunk",
              ]),
            }),
          )(event.message)
          if (Option.isSome(malformed))
            return yield* new ExecutionError({ reason: "InvalidInput" })
          const firstSequence = state.historyLength ?? state.history.length
          historyChanges.push({
            _tag: "Append",
            generation: state.generation ?? "initial",
            firstSequence,
            messages: [event.message],
          })
          state = {
            ...state,
            history: [],
            historyLength: firstSequence + 1,
            promptHeld: true,
          }
        }
        break
      }
      case "Context": {
        const native = Schema.decodeUnknownOption(
          Schema.TaggedStruct("NativeState", { value: Schema.Json }),
        )(event.update)
        if (Option.isSome(native)) {
          state = {
            ...state,
            nativeState: mergeNativeState(
              state.nativeState,
              native.value.value,
            ),
          }
          break
        }
        const metadata = Schema.decodeUnknownOption(
          Schema.TaggedStruct("TurnMetadata", {
            model: Schema.NullOr(Schema.String),
          }),
        )(event.update)
        if (Option.isSome(metadata)) break
        const system = Schema.decodeUnknownOption(
          Schema.TaggedStruct("System", { system: Schema.String }),
        )(event.update)
        if (Option.isSome(system)) {
          state = { ...state, system: system.value.system }
        } else {
          const tagged = Schema.decodeUnknownOption(
            Schema.Struct({
              _tag: Schema.Literals(["System", "TurnMetadata", "NativeState"]),
            }),
          )(event.update)
          if (Option.isSome(tagged))
            return yield* new ExecutionError({ reason: "InvalidInput" })
          state = { ...state, environment: event.update }
        }
        break
      }
      case "Usage": {
        const usage = {
          inputTokens: event.inputTokens,
          outputTokens: event.outputTokens,
          costUsd: event.costUsd ?? state.usage.costUsd,
          cacheRead: event.cacheRead ?? state.usage.cacheRead,
          cacheWrite: event.cacheWrite ?? state.usage.cacheWrite,
          contextTokens: event.contextTokens ?? state.usage.contextTokens,
        }
        if (
          usage.inputTokens < state.usage.inputTokens ||
          usage.outputTokens < state.usage.outputTokens ||
          usage.cacheRead < state.usage.cacheRead ||
          usage.cacheWrite < state.usage.cacheWrite
        ) {
          return yield* new ExecutionError({ reason: "SequenceConflict" })
        }
        state = { ...state, usage }
        break
      }
      case "Restart":
        state = { ...state, resumed: true }
        break
    }
  }
  yield* Schema.decodeUnknownEffect(P.SessionContext)({
    history: state.history,
    environment: state.environment,
    system: state.system,
  }).pipe(Effect.mapError(() => new ExecutionError({ reason: "InvalidInput" })))
  return { state, historyChanges }
})
