import { and, eq, sql, type SQL } from "drizzle-orm"
import { drizzle } from "drizzle-orm/d1"
import { SQLiteAsyncDialect } from "drizzle-orm/sqlite-core"
import { Context, Effect, Layer, Schema } from "effect"
import { Prompt } from "effect/ai"
import {
  encode,
  canonicalJson,
  type Json,
} from "../../../src/shared/HistoryCodec.ts"
import { initialSnapshot } from "../execution/Snapshot.ts"
import { D1Binding } from "../storage/D1.ts"
import { ImportInvalid } from "./Envelope.ts"
import { ImportGate, GateIdentity } from "./Gate.ts"
import { sha256, type ImportPlan } from "./Plan.ts"
import { sourceReceipts } from "./execution-schema.ts"
import type { PreparedPageContext } from "./Paged.ts"

const storageShape = {
  execution_sessions: {
    keys: ["session_id"],
    columns: [
      "session_id",
      "thread_id",
      "machine_id",
      "revision",
      "ended",
      "successor_id",
      "snapshot",
    ],
  },
  execution_requests: {
    keys: ["request_key"],
    columns: [
      "request_key",
      "session_id",
      "turn_id",
      "payload",
      "prompt",
      "state",
      "created_at",
      "admission_sequence",
    ],
  },
  execution_attempts: {
    keys: ["attempt_id"],
    columns: [
      "attempt_id",
      "session_id",
      "request_key",
      "turn_id",
      "machine_id",
      "incarnation_id",
      "claim_operation_id",
      "state",
      "committed_through",
      "outcome",
      "interruption",
      "created_at",
    ],
  },
  execution_events: {
    keys: ["attempt_id", "sequence"],
    columns: ["attempt_id", "sequence", "event"],
  },
  execution_history: {
    keys: ["session_id", "generation", "sequence"],
    columns: ["session_id", "generation", "sequence", "message"],
  },
  execution_turn_details: {
    keys: ["request_key"],
    columns: [
      "request_key",
      "model",
      "started_at",
      "ended_at",
      "origin",
      "native",
    ],
  },
  import_execution_receipts: {
    keys: ["workspace_id", "kind", "source_key"],
    columns: [
      "workspace_id",
      "kind",
      "source_key",
      "import_id",
      "plan_digest",
      "session_id",
      "turn_id",
      "value",
    ],
  },
  import_execution_updates: {
    keys: ["session_id", "sequence"],
    columns: [
      "session_id",
      "sequence",
      "import_id",
      "plan_digest",
      "value",
      "consumed_by",
    ],
  },
}
const PreparedValues = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Number, Schema.Null]),
)
const PreparedRow = Schema.Struct({
  table: Schema.Literals([
    "execution_sessions",
    "execution_requests",
    "execution_attempts",
    "execution_events",
    "execution_history",
    "execution_turn_details",
    "import_execution_receipts",
    "import_execution_updates",
  ]),
  keys: PreparedValues,
  values: PreparedValues,
  alternatives: Schema.optionalKey(
    Schema.Array(PreparedValues).check(Schema.isMaxLength(1)),
  ),
}).check(
  Schema.makeFilter((row) => {
    const shape = storageShape[row.table]
    return (
      Object.keys(row.keys).length === shape.keys.length &&
      shape.keys.every(
        (key) =>
          Object.hasOwn(row.keys, key) && row.keys[key] === row.values[key],
      ) &&
      [row.values, ...(row.alternatives ?? [])].every(
        (values) =>
          Object.keys(values).length === shape.columns.length &&
          shape.columns.every((key) => Object.hasOwn(values, key)),
      ) &&
      (row.alternatives ?? []).every((alternative) =>
        Object.keys(alternative).every(
          (key) =>
            alternative[key] === row.values[key] ||
            (row.table === "execution_sessions" && key === "snapshot") ||
            (row.table === "import_execution_updates" && key === "consumed_by"),
        ),
      )
    )
  }),
)
const Publication = Schema.Struct({
  sessionId: Schema.String,
  generation: Schema.String,
  historyLength: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  snapshot: Schema.String,
  consumedBy: Schema.String,
})
const SnapshotProvenance = Schema.fromJsonString(
  Schema.Struct({
    generation: Schema.String,
    historyLength: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    nativeState: Schema.Struct({
      sourceSessionId: Schema.String,
      import: GateIdentity,
    }),
  }),
)
export const PreparedExecutionOperation = Schema.Struct({
  row: PreparedRow,
  machineId: Schema.optionalKey(Schema.String),
  publication: Schema.optionalKey(Publication),
  verifyRow: Schema.optionalKey(PreparedRow),
})
export type PreparedExecutionOperation = typeof PreparedExecutionOperation.Type

type Value = string | number | null
type Values = Readonly<Record<string, Value>>
interface Row {
  readonly table: string
  readonly keys: Values
  readonly values: Values
  readonly alternatives?: ReadonlyArray<Values>
}
interface Step {
  readonly row: Row
  readonly writes?: ReadonlyArray<SQL>
  readonly condition?: SQL
  readonly bytes: number
  readonly verifyRow?: Row
  readonly machineId?: string
  readonly publication?: typeof Publication.Type
}
interface Prepared {
  readonly identity: GateIdentity
  readonly steps: ReadonlyArray<Step>
}
export class ExecutionTargets extends Context.Service<
  ExecutionTargets,
  {
    readonly prepare: (plan: ImportPlan) => Effect.Effect<void, ImportInvalid>
    readonly apply: (
      plan: ImportPlan,
      cursor: number,
      batchSize: number,
    ) => Effect.Effect<{ readonly nextCursor: number | null }, ImportInvalid>
    readonly applyPrepared: (
      identity: GateIdentity,
      operations: ReadonlyArray<PreparedExecutionOperation>,
      context: PreparedPageContext,
    ) => Effect.Effect<void, ImportInvalid>
  }
>()("chad/cloud/import/ExecutionTargets") {}

const json = (value: Json) => canonicalJson(value)
const bytes = (value: string) => new TextEncoder().encode(value).byteLength
const predicate = (values: Values) =>
  sql.join(
    Object.entries(values).map(
      ([key, value]) => sql`${sql.identifier(key)} IS ${value}`,
    ),
    sql` AND `,
  )
const matches = (row: Row) => sql`EXISTS (
  SELECT 1 FROM ${sql.identifier(row.table)} WHERE ${predicate(row.keys)}
  AND (${sql.join([row.values, ...(row.alternatives ?? [])].map(predicate), sql` OR `)})
)`
const allowed = (row: Row) => sql`NOT EXISTS (
  SELECT 1 FROM ${sql.identifier(row.table)} WHERE ${predicate(row.keys)}
) OR ${matches(row)}`
const insert = (row: Row) => sql`INSERT INTO ${sql.identifier(row.table)} (
  ${sql.join(Object.keys(row.values).map(sql.identifier), sql`, `)}
) VALUES (${sql.join(
  Object.values(row.values).map((value) => sql`${value}`),
  sql`, `,
)})
ON CONFLICT DO NOTHING`
const step = (
  row: Row,
  options: {
    readonly writes?: ReadonlyArray<SQL>
    readonly condition?: SQL
    readonly verifyRow?: Row
    readonly machineId?: string
    readonly publication?: typeof Publication.Type
  } = {},
): Step => ({
  row,
  ...options,
  bytes: bytes(JSON.stringify(row.values)),
})

type UpdateLine =
  | {
      readonly turn: string | null
      readonly outcome: "answered" | "failed" | "stopped"
      readonly failure: string | null
    }
  | { readonly notice: string; readonly text: string }
type TurnLine = Extract<UpdateLine, { readonly turn: string | null }>
const endedAs = (line: TurnLine) => {
  if (line.outcome === "answered")
    return "answered, but the answer could not be posted in the thread, so the owner has not read it"
  if (line.outcome === "stopped")
    return "was stopped, and chad posted that in the thread"
  return `failed with ${line.failure ?? "Internal"}, and chad posted that in the thread in place of an answer`
}
const counted = (line: TurnLine, count: number) => {
  if (line.outcome === "answered")
    return `${count} ${count === 1 ? "answer" : "answers"} could not be posted`
  if (line.outcome === "stopped")
    return `${count} ${count === 1 ? "turn was" : "turns were"} stopped`
  return `${count} ${count === 1 ? "turn" : "turns"} failed with ${line.failure ?? "Internal"}`
}
const updateBody = (lines: ReadonlyArray<UpdateLine>) => {
  const turns = lines.filter((line): line is TurnLine => "turn" in line)
  const notices = lines.filter(
    (line): line is Exclude<UpdateLine, TurnLine> => !("turn" in line),
  )
  if (lines.length === 0) return null
  const body: Array<string> = []
  const latest = turns.at(-1)
  if (latest !== undefined) {
    body.push(`Your last turn, ${latest.turn}, ${endedAs(latest)}.`)
    if (
      latest.outcome === "stopped" ||
      (latest.outcome === "failed" &&
        (latest.failure === "GaveUp" || latest.failure === "Internal"))
    ) {
      body.push(
        "The steps before the cut are in the history above. The step that was running was cut and may have partly run.",
      )
    }
    const earlier = new Map<string, Array<TurnLine>>()
    for (const line of turns.slice(0, -1)) {
      const key = `${line.outcome}:${line.failure ?? ""}`
      earlier.set(key, [...(earlier.get(key) ?? []), line])
    }
    const counts = [...earlier.values()].flatMap((same) =>
      same[0] === undefined ? [] : [counted(same[0], same.length)],
    )
    if (counts.length > 0)
      body.push(
        `Before it, since the last answer the owner read: ${counts.join("; ")}.`,
      )
  }
  if (notices.length > 0) {
    body.push("chad also posted these notices in the thread:")
    for (const notice of notices) body.push(`- ${notice.text}`)
  }
  return `# What chad posted in this thread\n\n${body.join("\n")}`
}

const foldedUpdate = Effect.fnUntraced(function* (
  plan: ImportPlan,
  sessionId: string,
) {
  const rows = plan.source.updates
    .filter((row) => row.session_id === sessionId)
    .sort((a, b) => a.seq - b.seq)
  const lines: Array<UpdateLine> = rows.map((row) => {
    if (row.turn_id !== null && row.outcome !== null) {
      return { turn: row.turn_id, outcome: row.outcome, failure: row.failure }
    }
    return { notice: row.notice_key ?? "", text: row.text ?? "" }
  })
  const waiting = new Set(
    lines.flatMap((line) => ("turn" in line ? [line.turn] : [])),
  )
  if (waiting.size > 0) {
    const turns = plan.source.turns
      .map((turn, index) => ({ turn, index }))
      .filter(({ turn }) => turn.session_id === sessionId)
    const read = turns
      .filter(({ turn }) => turn.outcome === "answered")
      .sort(
        (a, b) =>
          (b.turn.ended_at ?? -1) - (a.turn.ended_at ?? -1) ||
          b.index - a.index,
      )
      .find(({ turn }) => !waiting.has(turn.turn_id))
    const older = turns
      .filter(
        ({ turn }) =>
          (turn.outcome === "failed" || turn.outcome === "stopped") &&
          (turn.ended_at ?? -1) > (read?.turn.ended_at ?? -1) &&
          !waiting.has(turn.turn_id) &&
          turn.failure !== "ThreadGone",
      )
      .sort(
        (a, b) =>
          (a.turn.ended_at ?? -1) - (b.turn.ended_at ?? -1) ||
          a.index - b.index,
      )
    const prefix: Array<UpdateLine> = []
    for (const { turn } of older) {
      if (turn.outcome === "failed" || turn.outcome === "stopped") {
        prefix.push({
          turn: turn.turn_id,
          outcome: turn.outcome,
          failure: turn.failure,
        })
      }
    }
    lines.unshift(...prefix)
  }
  const body = updateBody(lines)
  const last = rows.at(-1)?.seq
  if (body === null || last === undefined) return null
  return yield* Schema.encodeEffect(Schema.toCodecJson(Prompt.Message))(
    Prompt.userMessage({
      content: [
        Prompt.textPart({
          text: `<environment-update>\n${body}\n</environment-update>`,
        }),
      ],
      options: { chad: { updates: last } },
    }),
  ).pipe(Effect.mapError(() => new ImportInvalid({ reason: "SourceSchema" })))
})

const build = Effect.fn("ExecutionTargets.build")(function* (plan: ImportPlan) {
  if (!plan.sourceReady || plan.blockers.length > 0)
    return yield* new ImportInvalid({ reason: "Blocked" })
  const identity: GateIdentity = {
    workspaceId: plan.settings.workspaceId,
    importId: plan.settings.importId,
    sourceDigest: plan.sourceDigest,
    planDigest: plan.planDigest,
  }
  const steps: Array<Step> = []
  const publications: Array<Step> = []
  const bindingFor = (
    table: "turns" | "commands" | "prompts" | "steers",
    key: string,
    sourceSessionId: string | null,
    thread: string | null = null,
  ) => {
    const explicit = plan.settings.historicalBindings?.find(
      (binding) => binding.table === table && binding.key === key,
    )
    if (explicit !== undefined) {
      const session = plan.sessions.find(
        (entry) => entry.source.id === explicit.sessionId,
      )
      return {
        machineId: explicit.machineId,
        sessionId: explicit.sessionId ?? null,
        threadId: session?.threadId ?? null,
        target: session?.target ?? null,
        policy: "explicit",
      }
    }
    let legacyThread = thread
    if (legacyThread === null && key.startsWith("message/")) {
      legacyThread = key.slice("message/".length, key.lastIndexOf("/"))
    }
    const timerThreads = plan.timers
      .filter((timer) =>
        key.startsWith(`timer/${timer.source.plugin}/${timer.source.name}/`),
      )
      .map((timer) => timer.source.thread)
    const candidates = plan.sessions
      .filter((entry) =>
        sourceSessionId !== null
          ? entry.source.id === sourceSessionId
          : entry.source.thread === legacyThread ||
            timerThreads.includes(entry.source.thread),
      )
      .filter(
        (entry) =>
          entry.machineId !== null &&
          entry.target !== null &&
          entry.threadId !== null,
      )
    const policies = new Set(
      candidates.map((entry) =>
        json({
          machineId: entry.machineId,
          threadId: entry.threadId,
          target: entry.target,
        }),
      ),
    )
    if (policies.size !== 1 || candidates[0] === undefined) return null
    const selected = candidates[0]
    return {
      machineId: selected.machineId,
      sessionId: sourceSessionId,
      threadId: selected.threadId,
      target: selected.target,
      policy: sourceSessionId === null ? "legacy-thread" : "session",
    }
  }
  const receipt = (
    kind: string,
    sourceKey: string,
    sessionId: string | null,
    turnId: string | null,
    value: Json,
    machineId?: string | null,
  ) => {
    const values = {
      workspace_id: identity.workspaceId,
      kind,
      source_key: sourceKey,
      import_id: identity.importId,
      plan_digest: identity.planDigest,
      session_id: sessionId,
      turn_id: turnId,
      value: json(value),
    }
    steps.push(
      step(
        {
          table: "import_execution_receipts",
          keys: {
            workspace_id: identity.workspaceId,
            kind,
            source_key: sourceKey,
          },
          values,
        },
        {
          ...(machineId == null ? {} : { machineId }),
          condition:
            machineId == null
              ? sql`1`
              : sql`EXISTS (SELECT 1 FROM execution_machines WHERE machine_id = ${machineId} AND revoked = 0)`,
        },
      ),
    )
  }
  for (const entry of plan.sessions) {
    if (
      entry.machineId === null ||
      entry.threadId === null ||
      entry.target === null ||
      entry.sourceChatSource === null
    ) {
      return yield* new ImportInvalid({ reason: "Blocked" })
    }
    const source = entry.source
    const generation = `import:${plan.planDigest}`
    const messages = plan.source.messages
      .filter((message) => message.session_id === source.id)
      .sort((a, b) => a.seq - b.seq)
    const wrappers: Array<Json> = []
    const messageReceipts: Array<{
      readonly seq: number
      readonly first: number
      readonly count: number
      readonly digest: string
    }> = []
    for (const message of messages) {
      const encoded = yield* Effect.promise(() => encode([message.message]))
      if (!encoded.ok)
        return yield* new ImportInvalid({ reason: "SourceSchema" })
      messageReceipts.push({
        seq: message.seq,
        first: wrappers.length,
        count: encoded.value.length,
        digest: yield* sha256(json(message.message)),
      })
      wrappers.push(...encoded.value)
    }
    const update = yield* foldedUpdate(plan, source.id)
    if (update !== null) {
      const encoded = yield* Effect.promise(() => encode([update]))
      if (!encoded.ok)
        return yield* new ImportInvalid({ reason: "SourceSchema" })
      wrappers.push(...encoded.value)
    }
    const nativeState = {
      version: 1,
      sourceSessionId: source.id,
      thread: source.thread,
      createdAt: source.created_at,
      endedAt: source.ended_at,
      kind: source.kind,
      chunks: source.chunks,
      generation: source.generation,
      fingerprint: source.fingerprint,
      lastMessageId: source.last_message_id,
      lastMessageAt: source.last_message_at,
      tasks: source.tasks,
      targetChatSource: entry.sourceChatSource,
      target: entry.target,
      import: identity,
    }
    const turns = plan.source.turns
      .map((turn, index) => ({ turn, index }))
      .filter(({ turn }) => turn.session_id === source.id)
      .sort(
        (a, b) =>
          (a.turn.started_at ?? -1) - (b.turn.started_at ?? -1) ||
          a.index - b.index,
      )
    const continuations = plan.pendingRequests.filter(
      (request) =>
        request.continuation &&
        request.admission.sessionId === source.id &&
        !plan.reconciliations.some(
          (entry) =>
            entry.table === "turns" &&
            entry.key === request.admission.requestKey,
        ),
    )
    const continuation = continuations[0]
    if (continuations.length > 1) {
      return yield* new ImportInvalid({
        reason: "Blocked",
        unsupportedTables: ["turns"],
      })
    }
    const latest =
      continuation === undefined
        ? turns.at(-1)?.turn
        : turns.find(
            ({ turn }) =>
              turn.request_key === continuation.admission.requestKey,
          )?.turn
    const usage =
      latest === undefined
        ? initialSnapshot().usage
        : {
            inputTokens: latest.input_tokens,
            outputTokens: latest.output_tokens,
            costUsd: null,
            cacheRead: latest.cache_read_tokens,
            cacheWrite: latest.cache_write_tokens,
            contextTokens: latest.context_tokens,
          }
    const held =
      continuation !== undefined &&
      plan.source.prompts.some(
        (prompt) => prompt.request_key === continuation.admission.requestKey,
      )
    const next = plan.sessions
      .filter(
        (other) =>
          other.threadId === entry.threadId &&
          (other.source.created_at > source.created_at ||
            (other.source.created_at === source.created_at &&
              other.source.id > source.id)),
      )
      .sort(
        (a, b) =>
          a.source.created_at - b.source.created_at ||
          a.source.id.localeCompare(b.source.id),
      )[0]
    const base = {
      ...initialSnapshot({
        history: [],
        environment: entry.context.environment,
        system: entry.context.system,
      }),
      generation,
      nativeState,
      turnId: latest?.turn_id ?? null,
      usage,
      resumed: continuation !== undefined,
      promptHeld: held,
    }
    const staged = json({
      ...base,
      historyLength: 0,
      importPublication: "Staging",
    })
    const published = json({
      ...base,
      historyLength: wrappers.length,
      importPublication: "Published",
    })
    const values = {
      session_id: source.id,
      thread_id: entry.threadId,
      machine_id: entry.machineId,
      revision:
        plan.source.turns.length +
        plan.executionRequests.length +
        plan.source.updates.length +
        1,
      ended: source.ended_at === null ? 0 : 1,
      successor_id: next?.source.id ?? null,
      snapshot: staged,
    }
    const finalValues = { ...values, snapshot: published }
    const row: Row = {
      table: "execution_sessions",
      keys: { session_id: source.id },
      values,
      alternatives: [finalValues],
    }
    steps.push(
      step(row, {
        machineId: entry.machineId,
        condition: sql`EXISTS (SELECT 1 FROM execution_machines WHERE machine_id = ${entry.machineId} AND revoked = 0)`,
      }),
    )
    receipt("sessions", source.id, source.id, latest?.turn_id ?? null, {
      nativeState,
      environment: entry.context.environment,
      system: entry.context.system,
    })
    for (const [sequence, message] of wrappers.entries()) {
      steps.push(
        step({
          table: "execution_history",
          keys: { session_id: source.id, generation, sequence },
          values: {
            session_id: source.id,
            generation,
            sequence,
            message: json(message),
          },
        }),
      )
    }
    for (const message of messageReceipts) {
      receipt("session_messages", String(message.seq), source.id, null, {
        seq: message.seq,
        session_id: source.id,
        generation,
        firstSequence: message.first,
        encodedCount: message.count,
        digest: message.digest,
      })
    }
    const updates = plan.source.updates.filter(
      (row) => row.session_id === source.id,
    )
    const consumedBy = `import-history:${plan.planDigest}`
    for (const update of updates) {
      const values = {
        session_id: source.id,
        sequence: update.seq,
        import_id: identity.importId,
        plan_digest: identity.planDigest,
        value: json(update),
        consumed_by: null,
      }
      steps.push(
        step({
          table: "import_execution_updates",
          keys: { session_id: source.id, sequence: update.seq },
          values,
          alternatives: [{ ...values, consumed_by: consumedBy }],
        }),
      )
    }
    publications.push(
      step(row, {
        verifyRow: { ...row, values: finalValues, alternatives: [] },
        machineId: entry.machineId,
        publication: {
          sessionId: source.id,
          generation,
          historyLength: wrappers.length,
          snapshot: published,
          consumedBy,
        },
        condition: sql`(SELECT COUNT(*) FROM execution_history
        WHERE session_id = ${source.id} AND generation = ${generation}) = ${wrappers.length}`,
        writes: [
          sql`UPDATE execution_sessions SET snapshot = ${published} WHERE session_id = ${source.id}`,
          sql`UPDATE import_execution_updates SET consumed_by = ${consumedBy}
          WHERE session_id = ${source.id} AND import_id = ${identity.importId}
          AND plan_digest = ${identity.planDigest} AND (consumed_by IS NULL OR consumed_by = ${consumedBy})`,
        ],
      }),
    )
  }
  const normalized = new Map(
    plan.executionRequests.map((request) => [
      request.sourceRequestKey,
      request,
    ]),
  )
  const pendingKeys = new Set<string>(
    plan.pendingRequests.map((request) => request.admission.requestKey),
  )
  const requestKeys = new Set([
    ...plan.source.turns
      .filter((turn) => !pendingKeys.has(turn.request_key))
      .map((turn) => turn.request_key),
    ...plan.pendingRequests
      .filter((request) => request.continuation)
      .map((request) => request.admission.requestKey),
    ...plan.pendingRequests
      .filter((request) => !request.continuation)
      .map((request) => request.admission.requestKey),
    ...normalized.keys(),
  ])
  const ordinals = new Map<string, number>()
  for (const requestKey of requestKeys) {
    const turn =
      plan.source.turns.find((turn) => turn.request_key === requestKey) ?? null
    const mapped = normalized.get(requestKey)
    const sessionId = mapped?.admission.sessionId ?? turn?.session_id ?? null
    const reconciliation = plan.reconciliations.find(
      (entry) => entry.table === "turns" && entry.key === requestKey,
    )
    const binding = bindingFor("turns", requestKey, sessionId)
    if (binding === null)
      return yield* new ImportInvalid({
        reason: "Blocked",
        unsupportedTables: ["turns"],
      })
    receipt(
      "turns",
      requestKey,
      sessionId,
      turn?.turn_id ?? mapped?.admission.turnId ?? null,
      {
        native: turn,
        disposition:
          reconciliation?.disposition ?? mapped?.disposition ?? "historical",
        reconciliation: reconciliation ?? null,
        binding,
      },
      binding.machineId,
    )
    if (sessionId === null) continue
    const pending =
      reconciliation === undefined &&
      (mapped?.disposition === "pending" ||
        mapped?.disposition === "continuation")
    if (turn?.turn_id === null && !pending) continue
    const session = plan.sessions.find((entry) => entry.source.id === sessionId)
    if (session?.machineId == null)
      return yield* new ImportInvalid({ reason: "SourceSchema" })
    if (
      turn?.outcome === null &&
      mapped === undefined &&
      reconciliation === undefined
    ) {
      return yield* new ImportInvalid({ reason: "Blocked" })
    }
    if (pending && session.source.ended_at !== null)
      return yield* new ImportInvalid({ reason: "Blocked" })
    const turnId =
      mapped?.admission.turnId ??
      turn?.turn_id ??
      `import:${yield* sha256(requestKey)}`
    const payload = mapped?.admission.payload ?? {
      _tag: "Message",
      source: "import-history",
      text: "",
      metadata: {
        _tag: "ImportedHistoricalRequest",
        originalOrigin: turn?.origin ?? null,
      },
    }
    let state = "Finished"
    if (reconciliation?.disposition === "confirmed-cancelled")
      state = "Cancelled"
    if (pending) state = "Pending"
    const ordinal = (ordinals.get(sessionId) ?? 0) + 1
    ordinals.set(sessionId, ordinal)
    const createdAt = turn?.started_at ?? session.source.created_at
    steps.push(
      step({
        table: "execution_requests",
        keys: { request_key: requestKey },
        values: {
          request_key: requestKey,
          session_id: sessionId,
          turn_id: turnId,
          payload: json(payload),
          prompt: mapped?.admission.prompt ?? null,
          state,
          created_at: createdAt,
          admission_sequence: ordinal,
        },
      }),
    )
    if (turn !== null) {
      steps.push(
        step({
          table: "execution_turn_details",
          keys: { request_key: requestKey },
          values: {
            request_key: requestKey,
            model: turn.model,
            started_at: turn.started_at,
            ended_at: turn.ended_at,
            origin: turn.origin,
            native: json(turn),
          },
        }),
      )
    }
    if (pending || turn === null) continue
    let outcome: Json = {
      _tag: "Stopped",
      reason:
        "Source work administratively reconciled; original outcome is retained in import provenance",
    }
    if (turn.outcome === "answered")
      outcome = {
        _tag: "Succeeded",
        result: { _tag: "ImportedTurn", requestKey, turnId },
      }
    if (turn.outcome === "failed")
      outcome = { _tag: "Failed", reason: turn.failure ?? "ImportedFailure" }
    if (turn.outcome === "stopped")
      outcome = {
        _tag: "Stopped",
        reason: turn.failure ?? "Imported stopped turn",
      }
    const attemptId = `import:${yield* sha256(json([identity.importId, requestKey, "attempt"]))}`
    steps.push(
      step({
        table: "execution_attempts",
        keys: { attempt_id: attemptId },
        values: {
          attempt_id: attemptId,
          session_id: sessionId,
          request_key: requestKey,
          turn_id: turnId,
          machine_id: session.machineId,
          incarnation_id: `import:${identity.sourceDigest}`,
          claim_operation_id: `import:${yield* sha256(json([identity.importId, requestKey, "claim"]))}`,
          state: "Finished",
          committed_through: 0,
          outcome: json(outcome),
          interruption: null,
          created_at: createdAt,
        },
      }),
    )
    steps.push(
      step({
        table: "execution_events",
        keys: { attempt_id: attemptId, sequence: 0 },
        values: {
          attempt_id: attemptId,
          sequence: 0,
          event: json({
            _tag: "Usage",
            inputTokens: turn.input_tokens,
            outputTokens: turn.output_tokens,
            cacheRead: turn.cache_read_tokens,
            cacheWrite: turn.cache_write_tokens,
            contextTokens: turn.context_tokens,
            costUsd: null,
          }),
        },
      }),
    )
  }
  for (const steer of plan.source.steers) {
    const original =
      steer.turn_id === null
        ? undefined
        : plan.source.turns.find((turn) => turn.turn_id === steer.turn_id)
    const binding = bindingFor(
      "steers",
      steer.request_key,
      original?.session_id ?? null,
    )
    if (binding === null)
      return yield* new ImportInvalid({
        reason: "Blocked",
        unsupportedTables: ["steers"],
      })
    receipt(
      "steers",
      steer.request_key,
      original?.session_id ?? null,
      steer.turn_id,
      { ...steer, binding },
      binding.machineId,
    )
  }
  for (const prompt of plan.source.prompts) {
    const binding = bindingFor("prompts", prompt.request_key, prompt.session_id)
    if (binding === null)
      return yield* new ImportInvalid({
        reason: "Blocked",
        unsupportedTables: ["prompts"],
      })
    receipt(
      "prompts",
      prompt.request_key,
      prompt.session_id,
      null,
      { ...prompt, binding },
      binding.machineId,
    )
  }
  for (const command of plan.source.commands) {
    const binding = bindingFor(
      "commands",
      command.event_key,
      null,
      command.thread,
    )
    if (binding === null)
      return yield* new ImportInvalid({
        reason: "Blocked",
        unsupportedTables: ["commands"],
      })
    receipt(
      "commands",
      command.event_key,
      null,
      null,
      { ...command, binding },
      binding.machineId,
    )
  }
  steps.push(...publications)
  if (steps.some((entry) => entry.bytes > 1024 * 1024))
    return yield* new ImportInvalid({ reason: "Limit" })
  return { identity, steps }
})

export const buildPreparedExecutionOperations = Effect.fn(
  "ExecutionTargets.buildPrepared",
)(function* (plan: ImportPlan) {
  const prepared = yield* build(plan)
  return yield* Schema.decodeUnknownEffect(
    Schema.Array(PreparedExecutionOperation),
  )(
    prepared.steps.map((entry) => ({
      row: entry.row,
      ...(entry.machineId === undefined ? {} : { machineId: entry.machineId }),
      ...(entry.publication === undefined
        ? {}
        : { publication: entry.publication }),
      ...(entry.verifyRow === undefined ? {} : { verifyRow: entry.verifyRow }),
    })),
  ).pipe(Effect.mapError(() => new ImportInvalid({ reason: "SourceSchema" })))
})

export const executionTargets = Layer.effect(
  ExecutionTargets,
  Effect.gen(function* () {
    const binding = yield* D1Binding
    const gate = yield* ImportGate
    const db = drizzle(binding)
    const dialect = new SQLiteAsyncDialect()
    const query = <A>(run: () => PromiseLike<A>) =>
      Effect.tryPromise({
        try: async () => await run(),
        catch: () => new ImportInvalid({ reason: "Conflict" }),
      })
    const atomic = Effect.fnUntraced(function* (
      statements: ReadonlyArray<SQL>,
    ) {
      const prepared = statements.map((statement) => {
        const built = dialect.sqlToQuery(statement)
        return { sql: built.sql, params: built.params }
      })
      const bindings = yield* Effect.forEach(
        prepared,
        Effect.fnUntraced(function* (entry) {
          const params = yield* Schema.decodeUnknownEffect(
            Schema.Array(
              Schema.Union([Schema.String, Schema.Number, Schema.Null]),
            ),
          )(entry.params).pipe(
            Effect.mapError(() => new ImportInvalid({ reason: "Target" })),
          )
          return binding.prepare(entry.sql).bind(...params)
        }),
      )
      return yield* query(() => binding.batch(bindings))
    })
    const owned = Effect.fnUntraced(function* (identity: GateIdentity) {
      const current = yield* gate.status
      if (
        current === null ||
        current.workspaceId !== identity.workspaceId ||
        current.importId !== identity.importId ||
        current.sourceDigest !== identity.sourceDigest ||
        current.planDigest !== identity.planDigest ||
        current.phase === "Open"
      )
        return yield* new ImportInvalid({ reason: "Conflict" })
      return current
    })
    const gateGuard = (
      identity: GateIdentity,
    ) => sql`INSERT INTO execution_guards (key,valid)
    VALUES (5, CASE WHEN EXISTS (SELECT 1 FROM import_gate WHERE id = 1
      AND workspace_id = ${identity.workspaceId} AND import_id = ${identity.importId}
      AND source_digest = ${identity.sourceDigest} AND plan_digest = ${identity.planDigest}
      AND phase = 'Activating') THEN 1 ELSE 0 END)`
    const readProgress = Effect.fnUntraced(function* (prepared: Prepared) {
      const rows = yield* query(() =>
        db
          .select()
          .from(sourceReceipts)
          .where(
            and(
              eq(sourceReceipts.workspaceId, prepared.identity.workspaceId),
              eq(sourceReceipts.kind, "import-progress"),
              eq(
                sourceReceipts.sourceKey,
                `execution:${prepared.identity.importId}`,
              ),
            ),
          )
          .limit(1),
      )
      const row = rows[0]
      if (row === undefined) return 0
      if (
        row.importId !== prepared.identity.importId ||
        row.planDigest !== prepared.identity.planDigest
      ) {
        return yield* new ImportInvalid({ reason: "Conflict" })
      }
      const progress = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(
          Schema.Struct({
            cursor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
            total: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
          }),
        ),
      )(row.value).pipe(
        Effect.mapError(() => new ImportInvalid({ reason: "Conflict" })),
      )
      if (
        progress.total !== prepared.steps.length ||
        progress.cursor > progress.total
      ) {
        return yield* new ImportInvalid({ reason: "Conflict" })
      }
      return progress.cursor
    })
    const prepare = Effect.fn("ExecutionTargets.prepare")(function* (
      plan: ImportPlan,
    ) {
      const prepared = yield* build(plan)
      yield* owned(prepared.identity)
      for (let offset = 0; offset < prepared.steps.length; offset += 32) {
        const results = yield* atomic(
          prepared.steps
            .slice(offset, offset + 32)
            .map(
              (entry) =>
                sql`SELECT CASE WHEN (${allowed(entry.row)}) THEN 1 ELSE 0 END AS valid`,
            ),
        )
        for (const result of results) {
          const decoded = yield* Schema.decodeUnknownEffect(
            Schema.Array(Schema.Struct({ valid: Schema.Literal(1) })),
          )(result.results).pipe(
            Effect.mapError(() => new ImportInvalid({ reason: "Conflict" })),
          )
          if (decoded.length !== 1)
            return yield* new ImportInvalid({ reason: "Conflict" })
        }
      }
    })
    const verifyPage = Effect.fnUntraced(function* (
      steps: ReadonlyArray<Step>,
    ) {
      if (steps.length === 0) return
      const results = yield* atomic(
        steps.map(
          (entry) =>
            sql`SELECT CASE WHEN ${matches(entry.verifyRow ?? entry.row)} THEN 1 ELSE 0 END AS valid`,
        ),
      )
      for (const result of results) {
        const rows = yield* Schema.decodeUnknownEffect(
          Schema.Array(Schema.Struct({ valid: Schema.Literal(1) })),
        )(result.results).pipe(
          Effect.mapError(() => new ImportInvalid({ reason: "Conflict" })),
        )
        if (rows.length !== 1)
          return yield* new ImportInvalid({ reason: "Conflict" })
      }
    })
    const apply = Effect.fn("ExecutionTargets.apply")(function* (
      plan: ImportPlan,
      cursor: number,
      batchSize: number,
    ) {
      if (
        !Number.isSafeInteger(cursor) ||
        cursor < 0 ||
        !Number.isSafeInteger(batchSize) ||
        batchSize < 1 ||
        batchSize > 32
      ) {
        return yield* new ImportInvalid({ reason: "Limit" })
      }
      const prepared = yield* build(plan)
      const state = yield* owned(prepared.identity)
      const completed = yield* readProgress(prepared)
      if (cursor > completed)
        return yield* new ImportInvalid({ reason: "Conflict" })
      if (cursor < completed || completed === prepared.steps.length) {
        let through = cursor
        let size = 0
        while (through < completed && through - cursor < batchSize) {
          const entry = prepared.steps[through]
          if (entry === undefined) break
          if (through > cursor && size + entry.bytes > 512 * 1024) break
          size += entry.bytes
          through += 1
        }
        yield* verifyPage(prepared.steps.slice(cursor, through))
        return {
          nextCursor: through === prepared.steps.length ? null : through,
        }
      }
      if (state.phase !== "Activating")
        return yield* new ImportInvalid({ reason: "Blocked" })
      let end = completed
      let size = 0
      let statementsCount = 5
      while (end < prepared.steps.length && end - completed < batchSize) {
        const entry = prepared.steps[end]
        if (entry === undefined) break
        const cost = 4 + (entry.writes?.length ?? 1)
        if (statementsCount + cost > 95) break
        if (end > completed && size + entry.bytes > 512 * 1024) break
        size += entry.bytes
        statementsCount += cost
        end += 1
      }
      const identity = prepared.identity
      const progressKey = `execution:${identity.importId}`
      const previous = json({ cursor: completed, total: prepared.steps.length })
      const next = json({ cursor: end, total: prepared.steps.length })
      const statements: Array<SQL> = [
        gateGuard(identity),
        sql`DELETE FROM execution_guards WHERE key = 5`,
        sql`INSERT INTO execution_guards (key,valid) VALUES (5, CASE WHEN
        NOT EXISTS (SELECT 1 FROM import_execution_receipts WHERE workspace_id = ${identity.workspaceId}
          AND kind = 'import-progress' AND source_key = ${progressKey}) OR
        EXISTS (SELECT 1 FROM import_execution_receipts WHERE workspace_id = ${identity.workspaceId}
          AND kind = 'import-progress' AND source_key = ${progressKey}
          AND import_id = ${identity.importId} AND plan_digest = ${identity.planDigest} AND value = ${previous})
        THEN 1 ELSE 0 END)`,
        sql`DELETE FROM execution_guards WHERE key = 5`,
      ]
      for (const entry of prepared.steps.slice(completed, end)) {
        statements.push(
          sql`INSERT INTO execution_guards (key,valid) VALUES (5, CASE WHEN
          (${allowed(entry.row)}) AND (${entry.condition ?? sql`1`}) THEN 1 ELSE 0 END)`,
          sql`DELETE FROM execution_guards WHERE key = 5`,
          ...(entry.writes ?? [insert(entry.row)]),
          sql`INSERT INTO execution_guards (key,valid) VALUES (5, CASE WHEN
          ${matches(entry.verifyRow ?? entry.row)} THEN 1 ELSE 0 END)`,
          sql`DELETE FROM execution_guards WHERE key = 5`,
        )
      }
      statements.push(sql`INSERT INTO import_execution_receipts
      (workspace_id,kind,source_key,import_id,plan_digest,session_id,turn_id,value)
      VALUES (${identity.workspaceId},'import-progress',${progressKey},${identity.importId},${identity.planDigest},NULL,NULL,${next})
      ON CONFLICT(workspace_id,kind,source_key) DO UPDATE SET value = excluded.value`)
      yield* atomic(statements)
      return { nextCursor: end === prepared.steps.length ? null : end }
    })
    const applyPrepared = Effect.fn("ExecutionTargets.applyPrepared")(
      function* (
        identity: GateIdentity,
        operations: ReadonlyArray<PreparedExecutionOperation>,
        context: PreparedPageContext,
      ) {
        const decoded = yield* Schema.decodeUnknownEffect(
          Schema.Array(PreparedExecutionOperation).check(
            Schema.isMinLength(1),
            Schema.isMaxLength(32),
          ),
          { onExcessProperty: "error" },
        )(operations).pipe(
          Effect.mapError(() => new ImportInvalid({ reason: "SourceSchema" })),
        )
        if (
          !/^[0-9a-f]{64}$/.test(context.normalizedPlanDigest) ||
          !Number.isSafeInteger(context.firstOperation) ||
          context.firstOperation < 0 ||
          !Number.isSafeInteger(context.totalOperations) ||
          !Number.isSafeInteger(context.pageIndex) ||
          context.pageIndex < 0 ||
          !Number.isSafeInteger(context.totalPages) ||
          context.pageIndex >= context.totalPages ||
          context.firstOperation + decoded.length > context.totalOperations ||
          bytes(JSON.stringify(decoded)) > 512 * 1024
        ) {
          return yield* new ImportInvalid({ reason: "Limit" })
        }
        const state = yield* owned(identity)
        if (state.phase !== "Activating")
          return yield* new ImportInvalid({ reason: "Blocked" })
        let statements: Array<SQL> = [
          gateGuard(identity),
          sql`DELETE FROM execution_guards WHERE key = 5`,
        ]
        for (const operation of decoded) {
          const row = operation.row
          if (
            row.table === "execution_history" &&
            row.values.generation !== `import:${context.normalizedPlanDigest}`
          ) {
            return yield* new ImportInvalid({ reason: "Conflict" })
          }
          if (row.table === "execution_sessions") {
            if (
              operation.machineId === undefined ||
              operation.machineId !== row.values.machine_id
            ) {
              return yield* new ImportInvalid({ reason: "Conflict" })
            }
            for (const values of [row.values, ...(row.alternatives ?? [])]) {
              const snapshot = yield* Schema.decodeUnknownEffect(
                SnapshotProvenance,
              )(values.snapshot).pipe(
                Effect.mapError(
                  () => new ImportInvalid({ reason: "SourceSchema" }),
                ),
              )
              const owner = snapshot.nativeState.import
              if (
                snapshot.generation !==
                  `import:${context.normalizedPlanDigest}` ||
                snapshot.nativeState.sourceSessionId !==
                  row.values.session_id ||
                owner.workspaceId !== identity.workspaceId ||
                owner.importId !== identity.importId ||
                owner.sourceDigest !== identity.sourceDigest ||
                owner.planDigest !== context.normalizedPlanDigest
              ) {
                return yield* new ImportInvalid({ reason: "Conflict" })
              }
            }
          }
          if (
            operation.verifyRow !== undefined &&
            operation.publication === undefined
          ) {
            return yield* new ImportInvalid({ reason: "Conflict" })
          }
          if (
            row.table === "import_execution_receipts" ||
            row.table === "import_execution_updates"
          ) {
            if (
              row.values.import_id !== identity.importId ||
              row.values.plan_digest !== context.normalizedPlanDigest ||
              (row.table === "import_execution_receipts" &&
                row.values.workspace_id !== identity.workspaceId)
            ) {
              return yield* new ImportInvalid({ reason: "Conflict" })
            }
          }
          const publication = operation.publication
          const conditions: Array<SQL> = [allowed(row)]
          if (operation.machineId !== undefined) {
            conditions.push(
              sql`EXISTS (SELECT 1 FROM execution_machines WHERE machine_id = ${operation.machineId} AND revoked = 0)`,
            )
          }
          let writes: ReadonlyArray<SQL> = [insert(row)]
          if (publication !== undefined) {
            const finalSnapshot = yield* Schema.decodeUnknownEffect(
              SnapshotProvenance,
            )(publication.snapshot).pipe(
              Effect.mapError(
                () => new ImportInvalid({ reason: "SourceSchema" }),
              ),
            )
            if (
              row.table !== "execution_sessions" ||
              row.keys.session_id !== publication.sessionId ||
              publication.generation !==
                `import:${context.normalizedPlanDigest}` ||
              publication.consumedBy !==
                `import-history:${context.normalizedPlanDigest}` ||
              finalSnapshot.historyLength !== publication.historyLength ||
              ![row.values, ...(row.alternatives ?? [])].some(
                (values) => values.snapshot === publication.snapshot,
              ) ||
              operation.verifyRow?.table !== row.table ||
              operation.verifyRow.keys.session_id !== publication.sessionId ||
              operation.verifyRow.values.snapshot !== publication.snapshot ||
              Object.entries(row.values).some(
                ([key, value]) =>
                  key !== "snapshot" &&
                  operation.verifyRow?.values[key] !== value,
              )
            ) {
              return yield* new ImportInvalid({ reason: "Conflict" })
            }
            conditions.push(sql`(SELECT COUNT(*) FROM execution_history WHERE session_id = ${publication.sessionId}
            AND generation = ${publication.generation}) = ${publication.historyLength}`)
            writes = [
              sql`UPDATE execution_sessions SET snapshot = ${publication.snapshot} WHERE session_id = ${publication.sessionId}`,
              sql`UPDATE import_execution_updates SET consumed_by = ${publication.consumedBy}
              WHERE session_id = ${publication.sessionId} AND import_id = ${identity.importId}
              AND plan_digest = ${context.normalizedPlanDigest}
              AND (consumed_by IS NULL OR consumed_by = ${publication.consumedBy})`,
            ]
          }
          if (statements.length + writes.length + 4 > 95) {
            yield* atomic(statements)
            statements = [
              gateGuard(identity),
              sql`DELETE FROM execution_guards WHERE key = 5`,
            ]
          }
          statements.push(
            sql`INSERT INTO execution_guards(key,valid) VALUES (5,CASE WHEN
            ${sql.join(
              conditions.map((condition) => sql`(${condition})`),
              sql` AND `,
            )} THEN 1 ELSE 0 END)`,
            sql`DELETE FROM execution_guards WHERE key = 5`,
            ...writes,
            sql`INSERT INTO execution_guards(key,valid) VALUES (5,CASE WHEN
            ${matches(operation.verifyRow ?? row)} THEN 1 ELSE 0 END)`,
            sql`DELETE FROM execution_guards WHERE key = 5`,
          )
        }
        if (statements.length > 2) yield* atomic(statements)
      },
    )
    return ExecutionTargets.of({ prepare, apply, applyPrepared })
  }),
)
