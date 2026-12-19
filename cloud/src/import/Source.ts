import { Cron, Effect, Result, Schema } from "effect"
import { Prompt } from "effect/ai"
import { ImportInvalid, limits } from "./Envelope.ts"
import type { Cell, ExportEnvelope } from "./Envelope.ts"

const Id = Schema.NonEmptyString
const Integer = Schema.Int.check(
  Schema.isBetween({
    minimum: Number.MIN_SAFE_INTEGER,
    maximum: Number.MAX_SAFE_INTEGER,
  }),
)
const Count = Integer.check(Schema.isGreaterThanOrEqualTo(0))
const Text = Schema.NullOr(Schema.String)
const Time = Schema.NullOr(Count)
const Json = Schema.fromJsonString(Schema.Json)
const NullableJson = Schema.NullOr(Json)
export const TimeZone = Schema.NonEmptyString.check(
  Schema.makeFilter((value) =>
    Result.isSuccess(Cron.parse("* * * * *", value)),
  ),
)
const Outcome = Schema.NullOr(
  Schema.Literals(["answered", "failed", "stopped"]),
)

export const Session = Schema.Struct({
  id: Id,
  thread: Id,
  created_at: Count,
  kind: Schema.NullOr(Schema.Literals(["direct", "channel", "thread"])),
  ended_at: Time,
  environment: NullableJson,
  system: Text,
  chunks: Schema.NullOr(
    Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
  ),
  generation: Count,
  fingerprint: Text,
  last_message_id: Text,
  last_message_at: Time,
  tasks: Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        kind: Schema.String,
      }),
    ),
  ),
})
export const Message = Schema.Struct({
  seq: Count,
  session_id: Id,
  message: Json,
})
export const Turn = Schema.Struct({
  request_key: Id,
  turn_id: Text,
  session_id: Text,
  origin: Schema.NullOr(Schema.Literals(["message", "plugin"])),
  origin_plugin: Text,
  origin_label: Text,
  started_at: Time,
  ended_at: Time,
  outcome: Outcome,
  failure: Text,
  failure_detail: Text,
  status_message_id: Text,
  starts: Count,
  graceful_cuts: Count,
  model: Text,
  input_tokens: Count,
  output_tokens: Count,
  cache_read_tokens: Count,
  cache_write_tokens: Count,
  context_tokens: Count,
})
export const Steer = Schema.Struct({ request_key: Id, turn_id: Text })
export const StoredPrompt = Schema.Struct({ request_key: Id, session_id: Text })
export const Command = Schema.Struct({
  event_key: Id,
  thread: Text,
  ran_at: Time,
})
export const Update = Schema.Struct({
  session_id: Id,
  seq: Count,
  turn_id: Text,
  outcome: Outcome,
  failure: Text,
  notice_key: Text,
  text: Text,
})
export const Notice = Schema.Struct({
  key: Id,
  last_sent_at: Time,
  holds: Schema.NullOr(Schema.Literals([0, 1])),
  recorded_at: Time,
  text: Text,
  delivered: Schema.NullOr(Schema.Literals([0, 1])),
})
export const Timer = Schema.Struct({
  plugin: Id,
  name: Id,
  cron: Text,
  timezone: Text,
  thread: Id,
  prompt: Schema.String,
  label: Schema.String,
  mention: Text,
  next_run: Count,
})
export const KeyValue = Schema.Struct({
  id: Id,
  value: Schema.String,
  value_type: Schema.Literals([0, 1]),
})
const Migration = Schema.Struct({
  migration_id: Count,
  name: Schema.NonEmptyString,
  created_at: Schema.String,
})
export const CronJob = Schema.Struct({
  name: Schema.NonEmptyString,
  prompt: Schema.String,
  at: Schema.optionalKey(Count),
  cron: Schema.optionalKey(Schema.NonEmptyString),
  timezone: Schema.optionalKey(TimeZone),
  thread: Schema.NonEmptyString,
  enabled: Schema.Boolean,
  notify: Schema.Boolean,
  owner: Schema.optionalKey(Schema.String),
  failures: Count,
  pausedBy: Schema.optionalKey(Schema.String),
  id: Schema.NonEmptyString,
  started: Schema.optionalKey(
    Schema.Struct({ turn: Schema.NonEmptyString, at: Count }),
  ),
})
export const DiscordState = Schema.Struct({
  resumeUrl: Schema.NonEmptyString.check(
    Schema.makeFilter((value) => {
      if (!URL.canParse(value)) return false
      const url = new URL(value)
      return (
        url.protocol === "wss:" &&
        url.username === "" &&
        url.password === "" &&
        (url.hostname === "gateway.discord.gg" ||
          url.hostname.endsWith(".discord.gg") ||
          url.hostname.endsWith(".discord.com"))
      )
    }),
  ),
  sequence: Schema.NullOr(Count),
  sessionId: Schema.NonEmptyString,
})

export const PersistedSessionContext = Schema.Struct({
  history: Schema.Array(Schema.Json),
  environment: Schema.NullOr(Schema.Json),
  system: Schema.NullOr(Schema.String),
})
export type PersistedSessionContext = typeof PersistedSessionContext.Type

export const HistoryChunk = Schema.Struct({
  index: Count,
  base64: Schema.String.check(
    Schema.isPattern(
      /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/,
    ),
    Schema.isMaxLength(32768),
  ),
})
export type HistoryChunk = typeof HistoryChunk.Type

const PendingMessage = Schema.Struct({
  key: Schema.NonEmptyString,
  connection: Schema.NonEmptyString,
  message: Schema.Json,
  attachments: Schema.Array(Schema.String),
})
const PendingPlugin = Schema.Struct({
  key: Schema.NonEmptyString,
  connection: Schema.NonEmptyString,
  plugin: Schema.NonEmptyString,
  label: Schema.String,
  prompt: Schema.String,
  mention: Schema.optionalKey(Schema.String),
  timer: Schema.optionalKey(
    Schema.Struct({ name: Schema.String, scheduledAt: Count }),
  ),
  queuedFor: Schema.optionalKey(Schema.String),
  session: Schema.optionalKey(Schema.String),
})
const PendingTimer = Schema.Struct({ plugin: Id, name: Id, at: Count })
const PendingTimerRun = Schema.Struct({
  key: Id,
  plugin: Id,
  name: Id,
  thread: Id,
  prompt: Schema.String,
  label: Schema.String,
  mention: Schema.optionalKey(Schema.String),
  scheduledAt: Schema.optionalKey(Count),
})
export const PendingIntent = Schema.TaggedUnion({
  Message: { payload: PendingMessage },
  Plugin: { payload: PendingPlugin },
  TimerWake: { payload: PendingTimer },
  TimerRun: { payload: PendingTimerRun },
  Unrecognized: { payload: Schema.NullOr(Schema.Json) },
})
export const ClusterIntent = Schema.Struct({
  rowKey: Id,
  kind: Schema.Literals([0, 1, 2]),
  entityType: Text,
  entityId: Text,
  requestId: Schema.Union([Schema.String, Schema.Int, Schema.Null]),
  intent: PendingIntent,
})

export const decodePendingIntents = Effect.fnUntraced(function* (
  envelope: ExportEnvelope,
) {
  const table = envelope.tables.find(
    (entry) => entry.name === "cluster_messages",
  )
  if (!table) return []
  const result: Array<typeof ClusterIntent.Type> = []
  for (const [index, row] of table.records.entries()) {
    const field = (name: string) => {
      const cell = row[table.columns.indexOf(name)]
      return cell === undefined ? null : cellValue(cell)
    }
    const processed = field("processed")
    if (processed !== 0 && processed !== 1)
      return yield* new ImportInvalid({ reason: "SourceSchema" })
    if (processed === 1) continue
    const entityType = field("entity_type")
    const entityId = field("entity_id")
    const rawPayload = field("payload")
    const payload =
      rawPayload === null
        ? null
        : yield* Schema.decodeUnknownEffect(Json)(rawPayload).pipe(
            Effect.mapError(
              () => new ImportInvalid({ reason: "SourceSchema" }),
            ),
          )
    let intent: typeof PendingIntent.Type = { _tag: "Unrecognized", payload }
    const parse = <A>(schema: Schema.ConstraintDecoder<A>) =>
      Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(
        payload,
      ).pipe(
        Effect.mapError(() => new ImportInvalid({ reason: "SourceSchema" })),
      )
    if (field("kind") === 0) {
      if (entityType === "Session" && field("tag") === "message")
        intent = { _tag: "Message", payload: yield* parse(PendingMessage) }
      else if (entityType === "Session" && field("tag") === "plugin")
        intent = { _tag: "Plugin", payload: yield* parse(PendingPlugin) }
      else if (entityType === "Timer" && field("tag") === "fire")
        intent = { _tag: "TimerWake", payload: yield* parse(PendingTimer) }
      else if (entityType === "TimerRuns" && field("tag") === "run")
        intent = { _tag: "TimerRun", payload: yield* parse(PendingTimerRun) }
    }
    result.push(
      yield* Schema.decodeUnknownEffect(ClusterIntent)({
        rowKey: `mailbox-row/${index}`,
        kind: field("kind"),
        entityType,
        entityId,
        requestId: field("request_id"),
        intent,
      }).pipe(
        Effect.mapError(() => new ImportInvalid({ reason: "SourceSchema" })),
      ),
    )
  }
  return result
})

export function encodeHistoryChunks(
  context: PersistedSessionContext,
): Array<HistoryChunk> {
  const bytes = new TextEncoder().encode(JSON.stringify(context))
  const chunks: Array<HistoryChunk> = []
  for (let offset = 0; offset < bytes.length; offset += 24576) {
    let binary = ""
    for (const byte of bytes.subarray(offset, offset + 24576))
      binary += String.fromCharCode(byte)
    chunks.push({ index: chunks.length, base64: btoa(binary) })
  }
  return chunks
}

export const decodeHistoryChunks = Effect.fnUntraced(function* (raw: unknown) {
  const chunks = yield* Schema.decodeUnknownEffect(
    Schema.Array(HistoryChunk).check(
      Schema.isMaxLength(Math.ceil(limits.fileBytes / 24576)),
    ),
  )(raw).pipe(
    Effect.mapError(() => new ImportInvalid({ reason: "SourceSchema" })),
  )
  const parts: Array<Uint8Array> = []
  let length = 0
  for (const [index, chunk] of chunks.entries()) {
    if (index !== chunk.index)
      return yield* new ImportInvalid({ reason: "Inventory" })
    const binary = atob(chunk.base64)
    const bytes = Uint8Array.from(binary, (character) =>
      character.charCodeAt(0),
    )
    length += bytes.length
    if (length > limits.fileBytes)
      return yield* new ImportInvalid({ reason: "Limit" })
    parts.push(bytes)
  }
  const bytes = new Uint8Array(length)
  let offset = 0
  for (const part of parts) {
    bytes.set(part, offset)
    offset += part.length
  }
  const text = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    catch: () => new ImportInvalid({ reason: "SourceSchema" }),
  })
  return yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(PersistedSessionContext),
  )(text).pipe(
    Effect.mapError(() => new ImportInvalid({ reason: "SourceSchema" })),
  )
})

function cellValue(cell: Cell) {
  switch (cell.type) {
    case "null":
      return null
    case "text":
      return cell.value
    case "text-chunks":
    case "blob-chunks":
      return cell.chunks.join("")
    case "real":
      return cell.value
    case "integer": {
      const value = Number(cell.value)
      if (!Number.isSafeInteger(value)) return cell.value
      return value
    }
    case "blob":
      return cell.value
  }
}

export const decodeRows = Effect.fnUntraced(function* <
  Fields extends Schema.Struct.Fields,
>(envelope: ExportEnvelope, name: string, schema: Schema.Struct<Fields>) {
  const table = envelope.tables.find((entry) => entry.name === name)
  if (!table) return []
  const fields = Object.keys(schema.fields)
  if (
    fields.length !== table.columns.length ||
    fields.some((field) => !table.columns.includes(field))
  )
    return yield* new ImportInvalid({ reason: "SourceSchema" })
  return yield* Effect.forEach(table.records, (record) => {
    const row = Object.fromEntries(
      table.columns.map((column, index) => {
        const cell = record[index]
        return [column, cell === undefined ? undefined : cellValue(cell)]
      }),
    )
    return Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(
      row,
    ).pipe(Effect.mapError(() => new ImportInvalid({ reason: "SourceSchema" })))
  })
})

export const decodeKeyValues = Effect.fnUntraced(function* (
  envelope: ExportEnvelope,
  name: string,
) {
  const table = envelope.tables.find((entry) => entry.name === name)
  const rows = yield* decodeRows(envelope, name, KeyValue)
  if (new Set(rows.map((row) => row.id)).size !== rows.length) {
    return yield* new ImportInvalid({ reason: "SourceSchema" })
  }
  const valueIndex = table?.columns.indexOf("value") ?? -1
  const values: Array<{
    readonly key: string
    readonly value: string | Uint8Array
  }> = []
  for (const [index, row] of rows.entries()) {
    const cell = table?.records[index]?.[valueIndex]
    if (
      (cell?.type !== "blob" && cell?.type !== "blob-chunks") ||
      row.value.length % 2 !== 0
    ) {
      return yield* new ImportInvalid({ reason: "SourceSchema" })
    }
    const bytes = new Uint8Array(row.value.length / 2)
    for (let byteIndex = 0; byteIndex < bytes.length; byteIndex++) {
      const high = row.value.charCodeAt(byteIndex * 2)
      const low = row.value.charCodeAt(byteIndex * 2 + 1)
      bytes[byteIndex] =
        (high <= 57 ? high - 48 : high - 87) * 16 +
        (low <= 57 ? low - 48 : low - 87)
    }
    if (row.value_type === 1) {
      values.push({ key: row.id, value: bytes })
    } else {
      const text = yield* Effect.try({
        try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        catch: () => new ImportInvalid({ reason: "SourceSchema" }),
      })
      values.push({ key: row.id, value: text })
    }
  }
  return values
})

export const decodeSource = Effect.fnUntraced(function* (
  envelope: ExportEnvelope,
) {
  const sessions = yield* decodeRows(envelope, "sessions", Session)
  const messages = yield* decodeRows(envelope, "session_messages", Message)
  const turns = yield* decodeRows(envelope, "turns", Turn)
  const steers = yield* decodeRows(envelope, "steers", Steer)
  const prompts = yield* decodeRows(envelope, "prompts", StoredPrompt)
  const commands = yield* decodeRows(envelope, "commands", Command)
  const updates = yield* decodeRows(envelope, "session_updates", Update)
  const notices = yield* decodeRows(envelope, "notices", Notice)
  const timers = yield* decodeRows(envelope, "timers", Timer)
  const pendingIntents = yield* decodePendingIntents(envelope)
  const migrations = yield* decodeRows(
    envelope,
    "effect_sql_migrations",
    Migration,
  )
  const knownMigrations = new Map([
    [1, "sessions"],
    [2, "turns"],
    [3, "kills"],
    [4, "updates"],
    [5, "timers"],
  ])
  if (
    new Set(migrations.map((row) => row.migration_id)).size !==
      migrations.length ||
    migrations.some((row) => knownMigrations.get(row.migration_id) !== row.name)
  )
    return yield* new ImportInvalid({ reason: "SourceSchema" })
  const ids = new Set(sessions.map((row) => row.id))
  if (ids.size !== sessions.length)
    return yield* new ImportInvalid({ reason: "SourceSchema" })
  for (const keys of [
    messages.map((row) => String(row.seq)),
    turns.map((row) => row.request_key),
    steers.map((row) => row.request_key),
    prompts.map((row) => row.request_key),
    commands.map((row) => row.event_key),
    updates.map((row) => JSON.stringify([row.session_id, row.seq])),
    notices.map((row) => row.key),
    timers.map((row) => JSON.stringify([row.plugin, row.name])),
  ]) {
    if (new Set(keys).size !== keys.length)
      return yield* new ImportInvalid({ reason: "SourceSchema" })
  }
  for (const row of sessions) {
    if (row.ended_at !== null && row.ended_at < row.created_at)
      return yield* new ImportInvalid({ reason: "SourceSchema" })
    if ((row.last_message_id === null) !== (row.last_message_at === null))
      return yield* new ImportInvalid({ reason: "SourceSchema" })
  }
  for (const row of messages) {
    if (!ids.has(row.session_id))
      return yield* new ImportInvalid({ reason: "SourceSchema" })
    yield* Schema.decodeUnknownEffect(Schema.toCodecJson(Prompt.Message))(
      row.message,
    ).pipe(Effect.mapError(() => new ImportInvalid({ reason: "SourceSchema" })))
  }
  for (const row of [...updates, ...prompts, ...turns]) {
    if (row.session_id !== null && !ids.has(row.session_id))
      return yield* new ImportInvalid({ reason: "SourceSchema" })
  }
  for (const row of turns) {
    if (
      row.graceful_cuts > row.starts ||
      (row.outcome !== null && row.ended_at === null) ||
      (row.ended_at !== null &&
        row.started_at !== null &&
        row.ended_at < row.started_at)
    )
      return yield* new ImportInvalid({ reason: "SourceSchema" })
  }
  for (const timer of timers) {
    if (
      timer.cron !== null &&
      (timer.timezone === null ||
        Result.isFailure(Cron.parse(timer.cron, timer.timezone)))
    )
      return yield* new ImportInvalid({ reason: "SourceSchema" })
  }
  return {
    sessions,
    messages,
    turns,
    steers,
    prompts,
    commands,
    updates,
    notices,
    timers,
    migrations,
    pendingIntents,
  }
})

export type SourceState = Effect.Success<ReturnType<typeof decodeSource>>
