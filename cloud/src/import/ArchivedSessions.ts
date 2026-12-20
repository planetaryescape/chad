import { Effect, Schema } from "effect"
import { ImportInvalid } from "./Envelope.ts"
import type { decodeSource } from "./Source.ts"

export const ArchivedSession = Schema.Struct({
  sessionId: Schema.NonEmptyString,
  evidence: Schema.NonEmptyString,
})

type Source = Effect.Success<ReturnType<typeof decodeSource>>

export const selectOperationalSource = Effect.fnUntraced(function* (
  source: Source,
  archived: ReadonlyArray<typeof ArchivedSession.Type>,
) {
  const ids = new Set(archived.map((entry) => entry.sessionId))
  if (
    ids.size !== archived.length ||
    archived.some(
      (entry) =>
        !source.sessions.some((session) => session.id === entry.sessionId),
    ) ||
    source.sessions.some(
      (session) => ids.has(session.id) && session.tasks.length > 0,
    ) ||
    source.turns.some(
      (turn) =>
        turn.session_id !== null &&
        ids.has(turn.session_id) &&
        turn.outcome === null,
    )
  )
    return yield* new ImportInvalid({ reason: "Classification" })
  const requests = new Set(
    source.turns
      .filter((turn) => turn.session_id !== null && ids.has(turn.session_id))
      .map((turn) => turn.request_key),
  )
  const turnIds = new Set(
    source.turns
      .filter((turn) => requests.has(turn.request_key))
      .flatMap((turn) => (turn.turn_id === null ? [] : [turn.turn_id])),
  )
  const threads = new Set(
    source.sessions
      .filter((session) => ids.has(session.id))
      .map((session) => session.thread),
  )
  if (
    source.sessions.some(
      (session) => !ids.has(session.id) && threads.has(session.thread),
    )
  )
    return yield* new ImportInvalid({ reason: "Classification" })
  for (const prompt of source.prompts) {
    if (prompt.session_id !== null && ids.has(prompt.session_id))
      requests.add(prompt.request_key)
  }
  if (
    source.pendingIntents.some(
      ({ intent, entityId }) =>
        (entityId !== null && (ids.has(entityId) || threads.has(entityId))) ||
        ((intent._tag === "Message" || intent._tag === "Plugin") &&
          requests.has(intent.payload.key)) ||
        (intent._tag === "Plugin" &&
          intent.payload.session !== undefined &&
          ids.has(intent.payload.session)),
    )
  )
    return yield* new ImportInvalid({ reason: "Blocked" })
  const operational: Source = {
    ...source,
    sessions: source.sessions.filter((session) => !ids.has(session.id)),
    messages: source.messages.filter((message) => !ids.has(message.session_id)),
    turns: source.turns.filter((turn) => !requests.has(turn.request_key)),
    steers: source.steers.filter(
      (steer) =>
        !requests.has(steer.request_key) &&
        (steer.turn_id === null || !turnIds.has(steer.turn_id)),
    ),
    prompts: source.prompts.filter(
      (prompt) => !requests.has(prompt.request_key),
    ),
    commands: source.commands.filter(
      (command) => command.thread === null || !threads.has(command.thread),
    ),
    updates: source.updates.filter((update) => !ids.has(update.session_id)),
  }
  const historical = [
    {
      table: "sessions",
      rows: source.sessions.length - operational.sessions.length,
    },
    {
      table: "session_messages",
      rows: source.messages.length - operational.messages.length,
    },
    { table: "turns", rows: source.turns.length - operational.turns.length },
    { table: "steers", rows: source.steers.length - operational.steers.length },
    {
      table: "prompts",
      rows: source.prompts.length - operational.prompts.length,
    },
    {
      table: "commands",
      rows: source.commands.length - operational.commands.length,
    },
    {
      table: "session_updates",
      rows: source.updates.length - operational.updates.length,
    },
  ].filter((entry) => entry.rows > 0)
  return { operational, historical }
})
