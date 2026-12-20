# Validated staged import

No module here discovers a live database or runs itself. All data used by tests
is disposable. Export approval, stage approval, activation approval and live
handover approval are distinct decisions.

## Contracts

- `Envelope.ts`: bounded version 1 transport and safe failures.
- `Preview.ts`: archive classification and bounded file read plan.
- `Source.ts`: exact current daemon table column/row decoders, prompt-message
  codec validation, JSON fields, signed-safe numeric conversion, relational
  checks, KV text/binary decoding, Discord state and cron job schemas.
- `Plan.ts`: `ImportSettings`, `planImport`, `ImportPlan` and source/plan SHA-256.
  Uses `workspace/Snapshots.convertSnapshots`, preserving IDs, revisions,
  sources, archived records and catalog relationships.
- `Writer.ts`: `ImportAuthorization`, `ImportTargets`, `stageImport` and
  `activateImport`. There is no permissive authorization implementation.
- `NativeTargets.ts`: bounded execution, workspace, plugin, connection, timer
  and notice adapter coordination.
- `Gate.ts`: persistent singleton pause, source/plan ownership and explicit release.
- `Receipt.ts`: immutable activation and verified coverage evidence.
- `Http.ts`: `makeImportHandler({ allowedOrigins })` and `OperatorApproval`.
  Integrate the handler into the API Worker with `Authentication`,
  `ImportArchive`, `PluginStore` and `ImportTargets` in its context.

The root exporter has no cloud imports, including type imports. Keep the two
Effect dependency graphs isolated.
Its read budget is one select per table and eight fixed SQL statements,
including `PRAGMA table_list`, which rejects virtual tables independently of
SQL comments or quoted identifiers.

## Planning

Call `planImport(privateExportText, settings)`. Settings identify the workspace,
import and source; explicitly assign sessions/timers; designate the Discord
connection/connector; and classify custom namespaces or retained tables.
Settings parse strictly. Unknown table/namespace ownership blocks classification.
Custom KV scopes require exact source SQL, exact source plugin identity and
explicit machine scope. Known todos and cron stores cannot be downgraded to arbitrary KV.

The small-text importer also accepts explicit `archivedSessions` entries:
`{ sessionId, evidence }`. Use them only after the owner approves archive-only
retention of those exact sessions. Their history, turns, linked steers, prompts,
commands and updates remain in the unchanged source archive, not normal cloud
conversations. Duplicate or unknown selections, shared live thread identities,
unfinished turns, background resources and pending session requests fail closed.
Operational and historical receipt counts split mixed tables and must sum to
the exact original table inventory. The prepared paged protocol rejects this
option; it must not silently claim support for archive-only session coverage.

`operationalTables` and `historicalTables` are separate. Operational source rows
are decoded into `source`, session contexts, timer definitions, cron jobs,
workspace snapshots, scoped records and connector records. Historical framework
records remain non-executable. Both representations retain source evidence.

`sourceReady` means the source has no unresolved disposition blockers. It does
not mean a target adapter exists or that an import happened. The plan digest
binds source bytes and parsed settings with an explicit mapping version.

Blockers retain unresolved turns, pending context/notice intent, unclassified
steering references, background tasks, conflicting live sessions, pending
mailboxes and missing machine/connector choices. Cron jobs without their own
timezone need an explicit `cronTimezone`; disabled jobs also need an explicit
machine choice through `cronMachines`. Active job/timer mismatches and in-flight
cron runs block activation. Timers retain the source's
`timer/<plugin>/<name>/<next_run>` request key. No blocker causes automatic
reassignment, deletion, notice delivery or reexecution.

## Staging

Compose the real `ImportArchive` and `PluginStore` services and supply an
operator authorization service that binds purpose, workspace/import, source
digest and plan digest to an explicit approval. Do not expose the writer behind
an unauthenticated route or supply an always-allow policy outside fixtures.

`stageImport` takes the source text, settings and `expectedPlanDigest`, plus an
optional `cursor` and `batchSize` (1 through 32). It reparses the source and
recomputes the digest before any store write. This writer caps input at 4 MiB
to bound its in-memory Worker footprint; larger exports need a reviewed
streaming ingestion boundary, not a silently partial import.

Each call writes at most 32 source/staging records plus bounded metadata and
one revision-guarded progress checkpoint. Return state is `Staging` with
`nextCursor`, or `Staged` with a null cursor. Continue with the exact same
source/settings and returned cursor. A stale cursor returns observed progress;
a cursor ahead of durable progress fails. A failed batch can be retried:
records are immutable and byte-identical duplicates succeed. No batch imports
an executable request.

The archive contains:

- Exact source-envelope UTF-8 bytes under `sqlite-envelope`.
- Independently recoverable table snapshots under
  `sqlite-table/<sha256(original table name)>`, including empty tables,
  column inventory, row counts and tagged cells.
- Source schema and provenance through the exact envelope, plus immutable
  source/plan identities and plan-bound disposition records.

Chunk keys are zero-padded ordinals. Payloads contain at most 24 KiB raw bytes,
encoded as base64; the complete serialized persistence record is checked
against the existing 64 KiB cap before any write. Table snapshots are indexed
by source store and chunk, not claimed to be queryable relational records.

Converted operational data and its manifest are staged in the
workspace-scoped `chad.import.staging` namespace, keyed by a hash of the import
identity. Progress uses compare-and-set. Archive sealing happens only after
all source/table/staging records are durable. Incomplete imports are not
readable as sealed recovery exports and cannot activate.

## Activation and actual target coverage

`activateImport` requires separate activation authorization. It checks source
readiness, sealed source evidence, complete source chunks, immutable staged
manifest and staged operational bytes before target preflight and application.
It never uses archived mailbox or lock rows as live ownership.

Native activation advances at most 32 target operations per call, with a
revision-guarded durable checkpoint. `Activating` returns a non-null
`nextCursor`; call again with the same immutable input until `Activated`.
Target preflight checks the current batch. An already completed activation is
a no-op, including after subsequent legitimate edits to the imported records.
Workspace entities and relationships are restored in guarded pages, followed
by revision publication. The former combined 700-record cap is removed;
individual domain snapshot limits still apply. Partial state remains hidden
behind the durable gate.

The included native target adapter actually imports:

- Converted task/note/catalog snapshots into native workspace tables, retaining
  individual record/catalog revisions and refusing a different nonempty target.
- Explicitly scoped KV strings/binary through guarded `PluginStore` mutations.
- Verified Discord resume state through the designated `ConnectionStore`
  owner, without a token or a second responder.
- Original sessions, chunked message history, turn accounting, execution dedupe
  receipts and pending updates through `ExecutionTargets`.
- Assigned timers, cron metadata and original queued identities through the
  gated Seed protocol, not ordinary timer Save or new admissions.
- Explicitly assigned notice state, suppression timestamps and reconciled
  delivery evidence. Ambiguous undelivered posts require owner reconciliation;
  import never posts notices. Exact source rows remain independently retained.

Notice timestamps retain source nulls. A legacy `delivered: 1` also represents
“nothing owed”, so it becomes Suppressed rather than a fabricated delivery
receipt. An explicitly confirmed completion becomes Observed Delivered;
unknown send times require `historicalTimestampUnknown: true` and source-bound
`import:<planDigest>` evidence. Both constructed and persisted records pass the
ordinary notice decoder before activation progress advances.

Cron definitions are workspace-global, with one explicit target machine per
job. The original job body remains distinct from target-machine and effective
timezone metadata. Machine-scoped physical timer IDs do not create independent
machine copies of the shared definition.

Identical retries do not increment record revisions. Target services retain
their revision/conflict guards. These services do not share one transaction:
an interrupted or conflicting activation may have committed a subset. Retry
only against the same immutable source/plan and reconcile conflicts explicitly.
Live authority is a separately approved handover, not an activation response.

Completion requires all adapter pages and an exact source/plan-bound operational
coverage result. A single mapped operational row is not proof of completeness.
The receipt inventories every classified table and requires verified operational
row totals to match required totals. Missing classifications, mappings or
reconciliations fail rather than producing an archive-only completion.

## Durable pause and runtime integration

Staging atomically acquires `import_gate` only when no destination attempt is
Running or Interrupted. Acquisition is source/plan-bound. There is no TTL,
automatic release, or crash-triggered unpause. Failures retain the pause.
Activation moves Staging to Activating; only a verified durable receipt permits
CompletePaused. A separate owner approval is required to move to Open.

Execution claims, admissions and standalone session creation must use
`executionAllowedSql` or `executionGuardSql` and its cleanup in the same D1
transaction as the write. A request-level check alone is insufficient. This
also applies to connection ingest, generic turn admission and thread resolution.
Timer dispatch must check the gate before observing/admitting work; admission
must retain its transactional guard. Seeded native wakes may poll while paused,
but cannot observe or admit an occurrence before their matching gate opens.

Mount owner import routes before `guardApplication`. Wrap all other application
routes with its before/after revision checks, suppressing raced partial reads.
The global gate is intentionally not scoped to a single connected machine.

## Owner-only operator API

The handler owns these endpoints:

- `/api/import/plan`: `{ text, settings }`, returning identities, inventory
  counts and blocker counts, not source prompts, history or record contents.
- `/api/import/stage`: the writer input plus an explicit `approval`.
- `/api/import/activate`: the same input with separate activation approval.
- `GET /api/import/status`: current gate and activation receipt.
- `POST /api/import/release`: exact gate identity and receipt ID, plus a separate
  matching approval with `purpose: "release"` and
  `acknowledgesLiveExecution: true`.

Only the existing owner bearer principal is admitted. Dashboard JWTs alone and
machine credentials cannot import. Unapproved browser origins are rejected.
CLI requests may omit Origin. Responses are non-cacheable, input is strictly
parsed, and the JSON request stream is bounded to 8 MiB, with the enclosed
source text separately capped at 4 MiB.

Approval contains `decision: "Approved"`, `purpose: "stage" | "activate"`,
`workspaceId`, `importId`, `sourceDigest`, `planDigest` and
`acknowledgesNoLiveExecution: true`. Every identity must match the recomputed
writer grant. A preview response is not an approval and the handler never
constructs an approved request automatically. The caller must obtain actual
owner consent before sending this attestation.

Activation is not permission for live agent execution or responder handover.
The durable gate prevents target execution during activation and reconciliation
when all runtime hooks above are installed. Source daemon quiescence remains
an independently evidenced operator responsibility. An acknowledgement alone
does not prove that the source responder stopped.

Worker composition is outside this module: mount `makeImportHandler` and
provide either the native target layer or a complete source restore adapter.
Provide the gate, execution, workspace, timer and notice adapters to
`nativeTargets`, plus plugin and connection persistence. Public composition uses
the unprovided `timerTargetsLayer`, with `TimerTargetImport` built from the same
public authority and private-pool-backed `PluginTurns` service. Do not reuse a
memoized layer with both local and pool-backed Sessions in one build graph.
Do not replace restore contracts with calls that enqueue new work.

## Evidence

`test/import-active.test.ts` exercises real local D1 services: strict current
source parsing, pending-work blocks, operator denial before writes, bounded
resumption, exact private source recovery, immutable-plan refusal, real
workspace/scoped/connector activation and explicit assignment refusal.
`test/import-export.test.ts` runs the host-side SQLite seam outside Workers, including the
maximum signed 64-bit integer with `setReadBigInts(true)` on fixture insertion
and export, and invokes the actual `bun scripts/cloud-export.ts` CLI against
that disposable source. `test/import-http.test.ts` verifies owner-only,
purpose-bound HTTP approval and real local D1 activation.
`test/import.test.ts` checks the read-only envelope preview.

The exporter supports bounded chunked text/blob cells, a 32 MiB encoded-row
budget and a 64 MiB total file budget. These are exporter capacities, not a
claim that the small-text Worker route accepts that entire range. Large source
activation requires the separately validated bounded-page protocol; a host-side
10 MiB export test alone is not Worker activation evidence.

## Large prepared native imports

`cloud/scripts/import-plan.ts` is a manual local operator. Run it inside the
cloud package dependency boundary:

```sh
nix develop .. -c bun scripts/import-plan.ts export.json settings.json private-plan
```

It reads an already exported file, never discovers or opens a live database,
and makes no network requests. Its exclusive output directory is private
(`0700`), and artifact files are private (`0600`). Planning is not approval.

`Paged.ts` and `Prepared.ts` verify immutable source chunk descriptors and typed
operation pages without reparsing the complete source on each Worker request.
Source chunks are 24 KiB; operation pages are bounded to 512 KiB and 32 records.
The manifest's approval/gate `planDigest` is distinct from its
`normalizedPlanDigest`. Both identities remain bound to the exact source.
Completion verifies native D1 coverage, persists the standard receipt and
leaves the gate `CompletePaused`.

The bounded mixed bridge separates application data from large message history.
Its immutable application-source slice is capped at 5 MiB, omits both the
`session_messages` table and its schema entries, and retains required session,
turn and mailbox evidence. Its own source hash remains distinct from the full
export hash and approval-manifest hash.

`nativeTargets` also provides `ApplicationImportTargets`: bounded
`prepare(plan, cursor)` and `apply(plan, cursor)` operations plus `verify(plan)`.
These skip execution restoration entirely, use separate durable progress and
verify only `applicationTables`. One application step consumes a full 32-step
budget and must occupy its own prepared HTTP page. Final mixed coverage must
combine completed application progress with separately verified execution
coverage; application completion alone cannot produce a full-state receipt.

Prepared builders combine execution coverage with the bounded application
bridge for workspace, plugin, connector, timer, shared cron and notice state.
An oversized application slice or unsupported native row fails explicitly,
never as partial completion. Source blockers and required reconciliations still
apply. The mixed HTTP scenario exercises 10 MiB history together with 1 MiB
Sentry state and the application domains, rather than treating a history-only
test as complete mixed-state acceptance.

Use Bun for the package test workflow and for the TypeScript exporter. The
host-side test project is separate because Workers does not implement
`node:sqlite` or subprocesses, not because the exporter requires a Node CLI.
