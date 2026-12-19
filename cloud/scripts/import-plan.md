# Prepare a bounded native import

Run from `cloud/`:

```sh
nix develop .. -c bun scripts/import-plan.ts source.json settings.json output-directory
```

`source.json` is an existing `chad-sqlite-export` envelope. `settings.json`
contains the normal import settings, including explicit machine and connector
assignments. The output directory must not already exist.

This command uses the cloud package's Effect runtime to validate and normalize
the source locally. It does not export a live database, make network requests,
write cloud state, approve an import, or release execution.

The output directory has mode `0700`; its files have mode `0600`:

- `manifest.json`: source identity, normalized-plan digest, prepared-manifest
  digest, table coverage, and chunk/page hashes and counts.
- `source-00000000.json`, etc.: bounded source-upload inputs.
- `page-00000000.json`, etc.: typed native-operation page inputs.
- `application-00000000.json`, etc.: immutable chunks of the bounded application
  source slice, when the source has application state.

Treat these files as private source data. Do not modify a prepared artifact.
Prepare a new output directory if the source or settings change.

## Supported state and limits

Core DTO pages restore sessions, session messages, turns, steers, prompts,
commands, and session updates. A separate application source slice restores
workspace, scoped plugin, connector, timer, cron, and notice state through the
existing native adapters. That slice must fit within 5 MiB, including its
settings and source metadata. It excludes both the `session_messages` table and
its schema entry, not the source's session, turn, or mailbox evidence.

The slice's source SHA-256 and parsed planner digest are distinct from the full
source SHA-256 and approved manifest digest. The manifest also binds the
application artifact's SHA-512, byte count, chunk hashes, and native target
count. The Worker verifies those bindings and the original source/settings
planner digest before creating a separate gated application plan. It never
reconstructs the original large export.

Explicitly obsolete timer wakeups and coordination-only framework history may
be retained without restoring a mailbox or executing it. Framework entries that
still have requires-reconciliation dispositions are rejected. Valid timer and
queue mappings use the application adapters. Completed framework rows remain
in the exact source archive; archived mailboxes are never executed.

The original source is retained exactly in the sealed `sqlite-envelope`
archive. Receipt inventories identify individual tables by
`sqlite-table/<sha256(table name)>`; the immutable manifest retains their names
and row counts.

Source chunks contain at most 24 KiB of original bytes. Operation pages contain
at most 32 logical target operations and 512 KiB of normalized JSON. Every
application operation has weight 32 and occupies its own page. It acknowledges
only after the native application batch has completed; a crash retries the
same durable native cursor. Application artifact chunks contain at most 16 KiB.
An individual operation or application slice that cannot fit is rejected with
`Limit`, never truncated. The source limit is 64 MiB. HTTP request envelopes
are limited to 2 MiB.

## Explicit owner approval and HTTP calls

The Worker must explicitly mount `makePreparedImportHandler` before the normal
application guard. These routes require owner authentication. Machine
credentials and dashboard-only credentials are not accepted. Browser calls
must use an allowed `Origin`; owner CLI calls may omit it.

Review the source digest, prepared manifest, settings, and coverage before
explicitly approving staging or activation. Approval is not produced by the
local planning command. Every request has this envelope:

```ts
const body = {
  input: operationInput,
  approval: {
    decision: "Approved",
    purpose: "stage",
    workspaceId: manifest.workspaceId,
    importId: manifest.importId,
    sourceDigest: manifest.sourceDigest,
    planDigest: manifest.planDigest,
    acknowledgesNoLiveExecution: true,
  },
}
```

Use the prepared manifest's `planDigest`, not `normalizedPlanDigest`.
The approval must match the request's purpose and exact workspace/import/source
and prepared-manifest identity. Send JSON with `Content-Type: application/json`
and `Authorization: Bearer <owner token>`. Keep authentication outside the
artifact and approval files. The examples here do not send requests.

| Order | POST path                          | `input`                                            | Approval purpose |
| ----- | ---------------------------------- | -------------------------------------------------- | ---------------- |
| 1     | `/api/import/prepared/begin`       | Object from `manifest.json`                        | `stage`          |
| 2     | `/api/import/prepared/source`      | Each source file's JSON object, in index order     | `stage`          |
| 3     | `/api/import/prepared/page`        | Each operation-page file's JSON object             | `stage`          |
| 3     | `/api/import/prepared/application` | Each application-chunk file's JSON object          | `stage`          |
| 4     | `/api/import/prepared/verify`      | Indexed address for every source chunk, in order   | `activate`       |
| 5     | `/api/import/prepared/apply`       | Indexed address for every operation page, in order | `activate`       |
| 6     | `/api/import/prepared/complete`    | Address without `index`                            | `activate`       |

An address is `{ workspaceId, importId, planDigest }`. An indexed address adds
`index`. Source and application-chunk files additionally contain `base64`;
operation-page files contain `text`. Use their existing objects as `input`, not strings containing
those objects.

Calls can be retried after a lost response. Native writes are guarded and
replay-safe, and verified/applied progress is durable. Do not advance past an
error or a missing preceding index. After completion, retry `complete` to
retrieve the same receipt rather than restarting staging.

Completion verifies supported table coverage and native publication, persists
the standard receipt, and leaves the gate `CompletePaused`. It does not
authorize live execution. Status and any separately approved live release use
the existing import status/release interface.
