# Offline SQLite export and staged cloud import

The exporter and local planner do not discover the running database, contact
Cloudflare, write cloud records, authorize execution or perform a handover.
Source export and each later cloud operation require separate explicit owner
approval. Implementation approval is not approval to read live data.

## Manual export

After approval, from the repository root:

```sh
nix develop -c bun scripts/cloud-export.ts \
  --source /explicit/approved/source.sqlite \
  --output /private/new-export.json \
  --owner-approved
```

Run an export in a named visible Rex terminal. There is no default source path,
daemon discovery, environment credential lookup, network access or overwrite
option. The approval flag records the operator's decision; it is not a substitute
for obtaining that decision. Prefer an approved offline copy. Do not copy only
the main file of a live WAL database: use an approved consistent backup procedure.

The source is opened with `node:sqlite` `DatabaseSync` and `readOnly: true`.
`query_only` and a single read transaction cover schema enumeration, records and
SQLite version metadata. A rollback ends the read snapshot. No source migrations
or SQL mutations run. Virtual tables fail closed because their external storage
and shadow-table semantics have not been verified.

Output creation is exclusive, mode `0600`, and synchronized before success.
Existing files and symlinks are not overwritten. Cleanup attempts to remove
incomplete output on handled failure; cleanup failure or a process kill can
still leave a partial private file. The
parser rejects partial JSON. Keep export directories private and apply the
owner's backup/retention policy. Exports can contain private content and secrets
already held in the database: encryption and transfer approval are separate
responsibilities. Do not print the file or include it in diagnostics.

Only safe result codes and table/row/byte counts go to stdout. Raw exceptions,
source contents, SQL, table names and paths are not printed on failure.

Bounds are 64 MiB serialized output, 100,000 total rows, 256 tables, 4,096 schema
objects, 32 MiB encoded row, a 30-second checked read budget and a 1-second SQLite
busy timeout. The budget is checked between schema objects/rows; it is not a
hard interrupt of a synchronous SQLite call. A limit failure is not a partial
successful export. Large text and blob cells use bounded chunks. Exports above
the small-text Worker limit use the prepared import protocol below; larger
stores still require a separately reviewed transport, not silently raised limits.

One connection scans tables serially. The SQL budget is one full-table select
per table plus eight fixed statements, including transaction controls and
metadata reads. There is no query per row and no network round trip.
Full scans are intentional for an offline complete export; no source index or
schema changes are needed. Preview batch offsets index arrays already decoded
from the file, not SQL `OFFSET` queries.

## Version 1 envelope

`cloud/src/import/Envelope.ts` exports `ExportEnvelope`, `Cell`, `ImportInvalid`
and `limits`. The script has no cloud package imports, including type imports.
Its local SQLite encoding types remain independent of both Effect installations;
the file-seam test checks compatibility with the cloud decoder.

The envelope contains:

- Format identity/version.
- Source basename, timestamp, SQLite version, `user_version`, `schema_version`
  and the read-transaction consistency boundary.
- All `sqlite_schema` objects, including indexes, views and triggers.
- One inventory entry per table, including empty and unknown tables: column
  names, row count, encoded record bytes and ordered records.
- Tagged cells: null, text, signed 64-bit integer as decimal text, finite real,
  and blob as lowercase hexadecimal. Large text/blob values use chunk arrays.
  Text that resembles an encoding stays text.

`recordBytes` counts the UTF-8 bytes of each canonical JSON row array, summed
without array separators. It is not SQLite page usage or a checksum. The
envelope is not signed or independently authenticated. A consistent read
transaction proves one source snapshot, not that an operator supplied the
correct source or that a file was unchanged during transfer.

## Read-only cloud preview

`cloud/src/import/Preview.ts` exports:

- `parseExport(text)`: bounded Effect parser returning the decoded envelope.
- `RetainedArchive`: explicit per-table retained-history disposition schema.
- `previewImport(text, dispositions?)`: validated counts and bounded batch plan.
- `ImportPreview`: preview contract, with cloud writes always forbidden.

The parser rejects mismatched table/schema inventory, duplicate tables/columns,
incorrect row lengths/counts/encoded byte totals, invalid cells, unsafe integer
ranges, excess envelope fields and exceeded limits. Parse failures expose safe
reason codes, never input values.

All statically inventoried application tables, default Cluster tables,
`chad_meta`, migration bookkeeping and listed SQLite housekeeping tables have
an explicit **retained archive only** disposition. This preserves their source
representation, not their active behavior. In particular, historical requests,
timers, replies and runner locks do not become executable cloud work.

Every `plugin_kv_*` namespace and any other unknown table blocks preview until
reviewed individually. Supply:

```ts
{
  table: "plugin_kv_reviewed_namespace",
  expectedSql: "the exact CREATE TABLE SQL from the private source envelope",
  disposition: "retained-archive",
  reason: "Reviewed retention decision pending verified decoder and scope"
}
```

The table must exist and its SQL must match exactly. Duplicate dispositions,
unclassified tables and mismatched dispositions fail with `Classification`.
Unclassified-table failures include a count, not untrusted source names.
An empty unknown table still blocks coverage. No prefix rule silently grants
custom namespaces workspace scope.

Successful previews report row/record-byte totals and batches of at most 128
rows, identified by table, offset and count, targeting `importArchive`.
Offsets apply to this immutable envelope only. They are not cross-export IDs
or SQLite cursors. The preview contains no record payloads.

`preservationCoverage: "classified"` means every table has a retention
disposition, not that archive records were written or verified in D1.
`operationalMigrationComplete` and `cloudWritesAllowed` are always `false`.
Archived tasks are not editable relational tasks; archived schedules do not run.
This slice does not claim full migration or restore.

## Operational import and handover

The archive-only preview above is not the operational importer. The staged
importer has active adapters for workspace records, sessions, chunked history,
turns, receipts, updates, scoped plugin values, connector state, timers, shared
cron definitions and notices. Framework mailboxes and locks remain archived,
never replayed as ownership.

Review [the import contracts](../cloud/src/import/README.md) and provide explicit
machine, connector, namespace and reconciliation settings. Unknown tables,
ambiguous ownership and unresolved source work block activation. A retained
archive alone cannot satisfy operational coverage.

For owner-approved proof sessions that must not become normal cloud
conversations, the small-text route supports exact `archivedSessions` selections
with evidence. All original bytes remain archived, and receipts distinguish
those rows from operational records. This option is not supported by the
prepared paged route.

For exports larger than the small-text route's 4 MiB limit, prepare private
bounded artifacts locally:

```sh
nix develop -c bun run --cwd cloud scripts/import-plan.ts \
  /private/source.json /private/settings.json /private/new-plan
```

The command makes no network requests and approves nothing. Follow
[the prepared import procedure](../cloud/scripts/import-plan.md) for the exact
owner-approved staging and activation requests. It binds original source bytes,
settings, typed operation pages and a separate application slice to one immutable
manifest. The application slice is capped at 5 MiB; it is not the entire history
export. Preserve the original source and private prepared artifacts.

Completion requires verified coverage and a durable receipt. It leaves execution
`CompletePaused`. Inspect `GET /api/import/status`, reconcile the target and
confirm that the old responder is paused. Only a separately approved
`POST /api/import/release` with the exact receipt and
`acknowledgesLiveExecution: true` opens the gate. Neither planning, staging nor
activation authorizes responder handover.

## Verification

`cloud/test/import.test.ts` exercises parsing, unknown-table refusal, exact
dispositions, counts and batching without a database.
`cloud/test/import-export.test.ts` uses disposable real SQLite files through
the public exporter and cloud parser: private file permissions, source
immutability, integer/blob/null/text/real preservation, overwrite refusal and
unknown-table retention.

The latter must run in a Node Vitest project, not the Cloudflare Workers pool,
because its seam is `node:sqlite`. The package integrator owns that test-project
routing. Those export tests do not read live data or prove D1 import, restoration
or runtime scheduling. Separate D1/HTTP and generated-production-pool acceptance
results are recorded in [the implementation status](./cloud-backend-progress.md).
