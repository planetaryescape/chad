# Cloud dashboard projections

`Activity` in `Activity.ts` owns the read-only D1 activity projection. Provide its
`layer` with `D1Binding`. `makeProjectionHandler` in `Http.ts` requires
`Activity | Authentication`; it handles `/api/activity` and returns `undefined`
for unrelated paths. It authenticates owner and dashboard reads itself, rejects
machine credentials, and emits private, non-cacheable responses.

The response and cursor retain the daemon Gateway and UI contract:

- `GET /api/activity?limit=20&before=<JSON cursor>`.
- Limits are integers from 1 through 100; unknown and repeated query parameters
  are rejected.
- Cursors contain `startedAt` and a positive `sequence`. Both descending sort
  components participate in the strict keyset boundary.
- One row represents one request's logical turn, regardless of reconciled
  attempts. The first attempt's creation timestamp and SQLite rowid remain its
  cursor identity. Unclaimed requests have not started and are excluded.
- The latest attempt's parsed terminal outcome maps to `answered`, `failed`, or
  `stopped`. An interruption or pending stop control is not a terminal outcome.
- Persisted request/attempt identities and payload/outcome schemas are parsed
  before returning public metadata. Prompts, result content, history, controls,
  and credential data are not part of this endpoint.

## Explicit data limitations

The execution schema does not persist a model identifier or completion timestamp.
These nullable public fields remain `null`, including on finished turns. They
are not inferred from unrelated session changes, notice delivery, or wall time.

History, controls, and events remain in their existing execution stores. Notices
remain in the persistence notice service. The activity contract has no fields for
those records; this projection does not substitute empty arrays or sum cumulative
Usage events.

The projection covers active execution records. Legacy archive rows are not
silently treated as current activity. Imported historical turns require an
explicit active mapping with preserved start/end/model/outcome data before those
fields can be represented faithfully here. Host and Sentry projections remain
unavailable rather than fabricating metrics or depending on daemon-local proxies.

## Query budget

Each page is one D1 SELECT returning at most `limit + 1` metadata rows. Correlated
first/latest-attempt lookups use the existing `execution_attempt_request` index;
the statement count does not grow with page size. Children such as history and
events are not loaded into the activity response.

No schema or index migration is included. The current schema has no index for
global `created_at DESC, rowid DESC` activity ordering, so the result bound and
keyset predicate do not guarantee bounded scanned work. A migration adding an
attempt creation-time ordering index should be considered before large history
volumes; the historical active mapping may need a dedicated activity table
instead. Cursor sequence values belong to this database and must not be reused
across a restore that changes rowids.
