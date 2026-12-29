import { sql } from "drizzle-orm"
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core"
import { initialSnapshot } from "./Snapshot.js"

export const machines = sqliteTable("execution_machines", {
  machineId: text("machine_id").primaryKey(),
  name: text("name").notNull(),
  capabilities: text("capabilities").notNull(),
  readyCapabilities: text("ready_capabilities").notNull().default("[]"),
  credentialHash: text("credential_hash").notNull(),
  incarnationId: text("incarnation_id"),
  revoked: integer("revoked", { mode: "boolean" }).notNull().default(false),
  draining: integer("draining", { mode: "boolean" }).notNull().default(false),
  presence: text("presence").notNull(),
  lastSeenAt: integer("last_seen_at").notNull(),
  revision: integer("revision").notNull().default(0),
})

export const incarnations = sqliteTable(
  "execution_incarnations",
  {
    machineId: text("machine_id")
      .notNull()
      .references(() => machines.machineId),
    incarnationId: text("incarnation_id").notNull(),
  },
  (t) => [primaryKey({ columns: [t.machineId, t.incarnationId] })],
)

export const sessions = sqliteTable(
  "execution_sessions",
  {
    sessionId: text("session_id").primaryKey(),
    threadId: text("thread_id").notNull(),
    machineId: text("machine_id")
      .notNull()
      .references(() => machines.machineId),
    revision: integer("revision").notNull().default(0),
    ended: integer("ended", { mode: "boolean" }).notNull().default(false),
    successorId: text("successor_id"),
    snapshot: text("snapshot")
      .notNull()
      .default(JSON.stringify(initialSnapshot())),
  },
  (t) => [
    uniqueIndex("execution_live_thread")
      .on(t.threadId)
      .where(sql`${t.ended} = 0`),
    index("execution_session_machine").on(t.machineId),
  ],
)

export const requests = sqliteTable(
  "execution_requests",
  {
    requestKey: text("request_key").primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.sessionId),
    turnId: text("turn_id").notNull(),
    payload: text("payload").notNull(),
    prompt: text("prompt"),
    state: text("state").notNull(),
    createdAt: integer("created_at").notNull(),
    admissionSequence: integer("admission_sequence").notNull().default(0),
  },
  (t) => [
    uniqueIndex("execution_request_turn").on(t.turnId),
    index("execution_pending_request").on(
      t.state,
      t.createdAt,
      t.admissionSequence,
      t.requestKey,
    ),
    index("execution_request_session").on(
      t.sessionId,
      t.state,
      t.admissionSequence,
      t.requestKey,
    ),
  ],
)

export const attempts = sqliteTable(
  "execution_attempts",
  {
    attemptId: text("attempt_id").primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.sessionId),
    requestKey: text("request_key")
      .notNull()
      .references(() => requests.requestKey),
    turnId: text("turn_id").notNull(),
    machineId: text("machine_id")
      .notNull()
      .references(() => machines.machineId),
    incarnationId: text("incarnation_id").notNull(),
    claimOperationId: text("claim_operation_id").notNull(),
    state: text("state").notNull(),
    committedThrough: integer("committed_through").notNull().default(-1),
    outcome: text("outcome"),
    interruption: text("interruption"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("execution_one_unresolved_attempt")
      .on(t.sessionId)
      .where(sql`${t.state} IN ('Running', 'Interrupted')`),
    uniqueIndex("execution_claim_operation").on(
      t.machineId,
      t.claimOperationId,
    ),
    index("execution_attempt_request").on(t.requestKey),
    index("execution_unresolved_machine").on(t.machineId, t.state, t.attemptId),
    check(
      "execution_attempt_state",
      sql`${t.state} IN ('Running', 'Interrupted', 'Finished', 'Reconciled')`,
    ),
    check(
      "execution_attempt_outcome",
      sql`(${t.state} = 'Finished') = (${t.outcome} IS NOT NULL)`,
    ),
  ],
)

export const events = sqliteTable(
  "execution_events",
  {
    attemptId: text("attempt_id")
      .notNull()
      .references(() => attempts.attemptId),
    sequence: integer("sequence").notNull(),
    event: text("event").notNull(),
  },
  (t) => [primaryKey({ columns: [t.attemptId, t.sequence] })],
)

export const history = sqliteTable(
  "execution_history",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.sessionId),
    generation: text("generation").notNull(),
    sequence: integer("sequence").notNull(),
    message: text("message").notNull(),
  },
  (t) => [primaryKey({ columns: [t.sessionId, t.generation, t.sequence] })],
)

export const operations = sqliteTable(
  "execution_operations",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.sessionId),
    operationId: text("operation_id").notNull(),
    kind: text("kind").notNull(),
    input: text("input").notNull(),
    result: text("result").notNull(),
  },
  (t) => [primaryKey({ columns: [t.sessionId, t.operationId] })],
)

export const controls = sqliteTable(
  "execution_controls",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.sessionId),
    operationId: text("operation_id").notNull(),
    attemptId: text("attempt_id")
      .notNull()
      .references(() => attempts.attemptId),
    control: text("control").notNull(),
    admissionSequence: integer("admission_sequence").notNull().default(0),
    acknowledged: integer("acknowledged", { mode: "boolean" })
      .notNull()
      .default(false),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.operationId] }),
    index("execution_pending_control").on(
      t.attemptId,
      t.admissionSequence,
      t.operationId,
    ),
  ],
)

export const guards = sqliteTable(
  "execution_guards",
  {
    key: integer("key").primaryKey(),
    valid: integer("valid").notNull(),
  },
  (t) => [check("execution_revision_guard", sql`${t.valid} = 1`)],
)
