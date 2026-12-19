# Execution storage and protocol

`Protocol.ts` owns version-one DTOs. `Services.ts` owns the application
capabilities. `D1.ts` provides all three services using the raw binding at the
storage seam and the injected `ExecutionRuntime`. `Runtime.ts` is the live
clock/UUID adapter. `Tables.ts`, re-exported by `schema.ts`, is the Drizzle
migration source. Application code does not modify Cluster mailbox tables.

Session revision checks, child writes and operation replay records commit in
one D1 batch. A CHECK guard aborts the entire batch on a stale session or
machine identity. A partial unique index permits at most one Running or
Interrupted attempt per session. Drizzle 0.45.4 cannot execute parameterized
`SQLiteRaw` queries inside its D1 batch implementation, so the adapter compiles
SQL with the Drizzle dialect and sends the prepared statements through the
binding's atomic batch operation. Reads use Drizzle select/from queries.

Presence is advisory. Contact loss never changes attempt ownership. A new
incarnation cannot claim over its predecessor. Restart reconciliation requires
an authenticated predecessor-lock attestation or owner confirmation, preserves
the turn ID, and appends a restart event. Only an explicit owner-confirmed stop
can resolve an outstanding revoked machine's attempt. These attestations are
authorization inputs, not proof derived from heartbeat expiry.

Registration capabilities are declarations, not live readiness. Executors
report actual ready plugins using `ReportCapabilitiesInput`; a new incarnation
clears readiness. Plugin claims consult the current readiness report.

## Hydration and history

`snapshot(principal, execution, page)` returns native context, cumulative logical
turn usage, and a history page. The first page uses `after: null` and
`expectedRevision: null`. Subsequent pages pass `next` as `after` and retain the
first page's revision. A revision conflict means discard the collected pages
and restart hydration. Each page reads at most 100 messages and 512 KiB of
serialized message content. The executor must collect every page before
starting a turn.

History is stored as ordered D1 rows, not an ever-growing snapshot JSON field.
History JSON supports `HistoryAppended`, `HistoryReplaced` and
`HistoryReplacementChunk`. A replacement chunk includes `replacementId`,
`chunk`, `final`, `messages` and `environment`. Chunk indexes start at zero.
Incomplete generations never replace readable history. The final chunk swaps
generations atomically. Authorized process restart discards an incomplete
generation but retains the previously readable history.

Usage events contain cumulative logical-turn counters. They replace counters
rather than being summed. Omitted optional cache/context counters retain their
previous values. A new logical turn resets usage while preserving conversation
history; restart reconciliation retains usage.

Execution events are bounded to 512 KiB of UTF-8 JSON. The transport must bound
checkpoint/completion bodies to 1 MiB and split batches by serialized bytes,
not just event count. Split history appends at message boundaries; use staged
replacement chunks for large replacements. A single JSON message exceeding the
event limit is explicitly unsupported by this protocol version and must pause
with an error, never be silently dropped or truncated.

Owner authentication, token creation/hashing, local process locks, redaction,
HTTP body limits and exactly-once external-action reconciliation are outside
this module. Database operation replay does not guarantee exactly-once tools.
