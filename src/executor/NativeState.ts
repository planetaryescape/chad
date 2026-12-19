import { Effect, Option, Schema } from "effect"
import type { ChatMessage } from "effect/chat"
import { TurnError } from "./TurnExecutor.ts"

export interface Draft {
  readonly chunks: Readonly<Record<string, string>>
  readonly generation: number
  readonly fingerprint: string | null
  readonly tasks: ReadonlyArray<{ readonly id: string; readonly kind: string }>
  readonly taskRevision?: number
  readonly producerIncarnation?: string
  readonly lastMessage: ChatMessage.ChatMessage | undefined
  readonly lastSource: Schema.Json | undefined
}

const Timestamp = Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))
const TaskState = Schema.Struct({
  tasks: Schema.Array(
    Schema.Struct({ id: Schema.String, kind: Schema.String }),
  ),
  taskRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  producerIncarnation: Schema.String,
})
const TaskBaseline = Schema.Struct({
  tasks: TaskState.fields.tasks,
  taskRevision: Schema.optionalKey(TaskState.fields.taskRevision),
  producerIncarnation: Schema.optionalKey(TaskState.fields.producerIncarnation),
})
export const ImportedState = Schema.Struct({
  version: Schema.Literal(1),
  sourceSessionId: Schema.String,
  thread: Schema.optionalKey(Schema.String),
  createdAt: Schema.optionalKey(Timestamp),
  endedAt: Schema.optionalKey(Schema.NullOr(Timestamp)),
  kind: Schema.optionalKey(
    Schema.NullOr(Schema.Literals(["direct", "channel", "thread"])),
  ),
  chunks: Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
  generation: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  fingerprint: Schema.NullOr(Schema.String),
  lastMessageId: Schema.NullOr(Schema.String),
  lastMessageAt: Schema.NullOr(Timestamp),
  ...TaskBaseline.fields,
  targetChatSource: Schema.optionalKey(Schema.Json),
  target: Schema.optionalKey(Schema.Json),
})

export const read = Effect.fnUntraced(function* (
  state: Schema.Json | undefined,
) {
  if (state === undefined || state === null) return undefined
  const imported = Schema.decodeUnknownOption(ImportedState)(state)
  if (Option.isSome(imported)) return imported.value
  yield* Schema.decodeUnknownEffect(TaskState, {
    onExcessProperty: "error",
  })(state).pipe(
    Effect.mapError(() => new TurnError({ reason: "InvalidHistory" })),
  )
  return undefined
})

export const readTasks = (state: Schema.Json | undefined) =>
  state === undefined || state === null
    ? Effect.undefined
    : Schema.decodeUnknownEffect(TaskBaseline)(state).pipe(
        Effect.mapError(() => new TurnError({ reason: "InvalidHistory" })),
      )
