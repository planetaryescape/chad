# Cloud-backed native executors

The cloud backend owns application records in D1 and coordination in Effect
Cluster Durable Objects. Registered native machines run model turns, tools and
chat connections. Local files, credentials and process locks remain local.
The separate Asphodel backend is unchanged.

Implementation and local test results do not authorize deployment, reading the
live SQLite database, importing records or restarting the current responder.
See [implementation status](./cloud-backend-progress.md) before handover.

## Current live deployment

The separately approved 20 December 2026 handover is released. The public API is
`https://chad-prod-api.guideg6.workers.dev`; workspace `personal` uses the
explicitly assigned `nix-desktop` machine. D1 owns application records and the
private Cluster pool owns coordination. The separate Asphodel service is
unchanged.

The Nix desktop retains the systemd user service, Nix, visible Rex and Podman
launch path. `chad-desktop.service` supervises image
`localhost/chad-desktop:discord-wake-27a9391` in the Rex tab
`Chad · desktop runtime`.
The live container is `chad-desktop-20261129`, with the separate
`chad-cloud-data-20261220` volume and a machine-only cloud credential.

The original stopped container, `chad-desktop-local-rollback-20261220`, and its
`chad-desktop-data-20261129` volume are retained. Do not start that responder
alongside the live one. After release, rollback requires reconciliation of new
cloud work, not merely a service restart.
The stopped cloud executor before the feedback fix is also retained as
`chad-desktop-cloud-pre-progress-20261220`. It shares the live cloud volume and
must not run alongside the replacement.

OpenCode and Claude Code retain their existing `chad` connection names and now
use the cloud `/mcp`. OpenCode discovery and an actual task read passed; Claude
Code connection health passed. Browser dashboard sign-in is still disabled
pending Cloudflare Access configuration.

The stock local `chad status` has a two-second deadline and can show `silent`
while the cloud-backed report is still running. The extended socket diagnostic
returned `ready` with no standing problems, and direct cloud machine status
returned the restored usage records. Check container health, cloud presence and
the visible runtime before treating this CLI timeout as a stopped executor.
See the handover evidence and remaining acceptance boundaries in
[implementation status](./cloud-backend-progress.md).

### Metadata release, 27 December 2026

The owner-approved release applied migration `0008_yummy_silver_centurion` and
updated the existing public API in place. No resources were replaced or deleted,
and no native responder was restarted. Authenticated before-and-after task,
complete-note and Catalog snapshots matched exactly.

Cloud HTTP and MCP expose metadata reads, filtering and record-revision-guarded
handoff changes. Live MCP discovery advertised 33 tools, including
`metadata_get`, `metadata_list` and `metadata_set_handoff`; a metadata tool call
succeeded. Capture accepts authorship and handoff while retaining the existing
Todo and Note response shapes. Historical records default to `unknown`/`none`.
MCP capture defaults unspecified authorship to `agent`; legacy HTTP capture
defaults to `unknown`. Handoff never grants execution authority.

The direct Worker hostname is protected by Cloudflare Access. Release checks
used the existing authenticated `https://chad.local.pxp.sh` gateway without
changing Access policy, the owner credential or OAuth grants. Unauthenticated
metadata access was denied. The GitHub PR view remains `not_configured` because
the deployment configuration supplies no GitHub PR credential.

This release does not connect the iPhone to cloud storage or activate its local
journal. Phone installation and data preservation checks remain separate.

### Client credential storage, 28 December 2026

The owner-approved database-only release applied
`0009_client_credentials.sql` to the existing `chad-prod-workspace` database.
The migration only creates the independent `client_credentials` table, with
credential hashes, capability grants, expiry, revocation, revisions and
timestamps. It does not seed credentials or modify existing application rows.

Before applying, a metadata-only inspection verified all nine existing Alchemy
migration hashes and found only this migration pending. Both plan and apply used
`--include WorkspaceDatabase`; only `DatabaseMigrations` and
`WorkspaceDatabase` changed. No Worker, Cluster pool, recording resource,
Access policy or native responder was deployed or restarted.

Post-apply metadata verifies ten matching migration hashes, the expected table
and its primary-key index, and no pending migration. Existing local Amp MCP
discovery still returns the same 33 workspace tools. The upgrade test applies
the migration over existing task/note fixtures and verifies their complete rows
are unchanged.

At that release, the credential services were not wired to HTTP or MCP, and no
active client credential or executor/admin grant was issued. Runtime
authentication and the expanded MCP surface are now implemented locally but
remain undeployed; see `cloud/src/auth/README.md`. Amp cloud access, capability
enforcement and the Cloudflare-account isolation boundary remain separate work.
Run the metadata-only inspector from `cloud/`
through the repo flake with `ALCHEMY_PROFILE=default` and
`bun scripts/inspect-workspace-schema.ts`; never print deployment state or
credential values to inspect migration status.

## Discord turn feedback

Ordinary cloud-backed Discord messages first show a best-effort receipt in parallel with
cloud admission. "Received" does not claim durable acceptance; "Saved" appears
only after admission succeeds. An uncertain admission keeps that distinction.
The executor takes over the same message for working status and the Stop button
before plugin/context preparation and the model stream, then updates it with redacted
script, sub-agent, compaction and retry progress, and is removed before the final
answer or when the turn scope closes. A failed status post does not prevent the
turn from running. Status messages are best-effort, attempt-scoped feedback, not
durable execution receipts; an abrupt process kill can leave a stale message.
Receipt operations have a two-second deadline and pending feedback expires after
ten minutes. Receipt-post failures do not prevent durable admission.
The live verification observed a receipt in 836 milliseconds and the same
message's transition to working progress. The full reply still took about
35 seconds; the receipt does not claim the turn has started or finished.

Successful native Discord admission also signals the local executor immediately,
without waiting for receipt posting or editing. Signals coalesce into one pending
wake-up; they do not contain work or grant execution authority. The executor still
lists and claims cloud work through the existing authority checks, with the
two-second poll retained for missed signals, restarts and externally admitted
work. A signal received during a turn schedules another pass, not a parallel turn.

Native request timing logs separate admission, claim and each snapshot page.
History restoration also logs its page count, record count, encoded history bytes
and total duration, including decoding. Other execution requests have debug-level
timings to avoid recording every idle poll at info level. Timing logs include no
request bodies, credentials or conversation contents. These are local timing
measurements, not exported distributed traces. History is still restored from
the cloud on each claim; no local history cache has been introduced.

The first live wake-up run measured 3.968 seconds for the admission request,
2.004 seconds for the claim request and 3.270 seconds for history restoration.
History required two snapshot requests, returning 131 encoded records totaling
837,387 bytes; the requests took 1.804 and 1.462 seconds. Decoding and local
restoration overhead was only a few milliseconds. The initial receipt appeared
in 757 milliseconds. Persisted admission-to-claim time was still 3.802 seconds:
removing the poll delay does not remove discovery, authority and claim requests.
This run does not establish an end-to-end speedup. Further optimization needs
to reduce cloud round trips and repeated history transfer without weakening
revision or ownership checks.
The full reply took 62.790 seconds in that run, with a Finished attempt,
a Delivered answer notice and no runtime restart.

Final answers use the machine's single notice dispatcher and its delivery lock.
Once an answer intent is durable, a lost delivery acknowledgement stays with
that dispatcher for reconciliation instead of failing the turn. Do not create a
second dispatcher for a turn: its reservation recovery can race an in-flight
delivery owned by the main dispatcher.

## Install and validate

Run commands from the repository root through Nix:

```sh
nix develop -c bun install --frozen-lockfile
nix develop -c bun install --cwd ui --frozen-lockfile
nix develop -c bun install --cwd cloud --frozen-lockfile
nix develop -c bun scripts/check-peers.ts
nix develop -c bun scripts/check-peers.ts ui
nix develop -c bun scripts/check-peers.ts cloud
nix develop -c bun run test
nix develop -c bun run test:image
nix develop -c bun run --cwd cloud test
```

Each install boundary has its own lockfile and compiler. Bun is the package
manager; Node remains the daemon and test runtime.

## Cloud configuration

The Alchemy entrypoint is `cloud/alchemy.run.ts`. It declares D1 migrations, the
private Cluster pool, the public API Worker and its authenticated dashboard
assets. Dashboard compilation is an Alchemy build resource, not a separate
pre-deploy shell step.

The public API declares the Cloudflare placement hint `aws:eu-west-1` so its
default fetch handler runs near the Western Europe D1 primary, rather than doing
each database round trip from the incoming request's edge location. This is a
Cloudflare execution hint, not an AWS deployment or a database migration. It does
not move existing Durable Objects or change machine assignment. Live settings
confirm targeted placement, and requests entering `JNB` return
`cf-placement: remote-LHR`.

The placement experiment repeated the same read-only snapshot request before and
after deployment. Revision 632, 67 records, cursor 66 and the 599,021-byte response
were unchanged. Two-read averages fell from 1.905 to 1.565 seconds, about 18%.
Machine-list read averages fell from 465 to 386 milliseconds. These small samples
show lower request latency, not a measured improvement in full reply time.

Configure the owner API credential and dashboard origin through the deployment
environment. Browser dashboard access also requires the matching Cloudflare
Access issuer, audience and owner subject. Empty Access settings disable
browser authentication; they do not make the dashboard public.

The private pool gateway credential is server-only. Neither it nor the owner
API credential belongs in dashboard assets or native executor environments.

### Approved infrastructure deployment

Run deployment commands in a named Rex terminal from the repository root:

```sh
umask 077
nix develop -c bun run --cwd cloud plan --stage prod --profile default --no-input
nix develop -c bun run --cwd cloud deploy --stage prod --profile default --yes --no-input
nix develop -c find cloud/.alchemy/state/ChadCloud/prod -type f -exec chmod 600 {} +
```

Deploy only after reviewing the plan and obtaining approval. Replacements,
deletions, adoption and live-data handover need their own review.

Keep the existing `cloud/.env` private, mode `0600`, and outside Git. It holds
the owner key and deployment settings; do not regenerate the key on each deploy.
Protect `cloud/.alchemy` with mode `0700` and its state files with mode `0600`.
The pinned state writer recreates updated files as `0644` even with `umask 077`,
so reapply the file modes after every deployment.
Retain a secure backup of that state, which includes deployment identity and
generated credentials. Do not delete it to fix a failed deployment.

`DatabaseMigrations` is an Alchemy build resource. It validates the Drizzle journal
against the source SQL inventory and copies unchanged SQL into a flat deployment
artifact that Alchemy supports. The SQL and generator metadata under
`cloud/migrations` remain authoritative. Missing files, unjournaled SQL and stale
output fail closed.

The generated Cluster pool receives a native D1 binding contribution. Its
`workers.dev` hostname and previews are disabled; the public API calls it through
the authenticated service binding.

## Register machines

An authenticated owner registers each machine through
`POST /api/machines/register` with:

```json
{
  "machineId": "desktop",
  "name": "Desktop executor",
  "capabilities": ["todos"]
}
```

The response includes that machine's credential. Capture it in a private
credential store without printing it in logs, chat or command history.
Use a different identity and credential for every machine.

The native daemon selects cloud mode when these variables are configured:

- `CHAD_CLOUD_URL`: HTTPS public API origin. HTTP is accepted only for localhost.
- `CHAD_CLOUD_MACHINE_ID`: the registered identity.
- `CHAD_CLOUD_MACHINE_TOKEN`: that machine's credential, never the owner token.
- `CHAD_CLOUD_WORKSPACE_ID`: the explicitly selected workspace for plugin state.

Partial configuration fails closed. With none of these variables configured,
the existing local daemon mode is unchanged.

A machine that also runs chat ingress sets:

- `CHAD_CLOUD_CONNECTOR_CONNECTIONS`: comma-separated configured connection IDs.

The owner must designate each connection through
`POST /api/connections/configure`, including its workspace, connector machine,
connection ID, allowed actor IDs and expected policy revision. Local
configuration alone grants no cloud connection authority.

## Ownership and recovery

Sessions stay assigned to a machine. An offline machine's work waits; another
machine does not take it automatically. Explicit reassignment is fenced against
unresolved attempts and pending cron work. Cancel pending cron work before
reassigning its conversation; accepted work is not moved to the new machine.
Owners can cancel a pending request through `POST /api/sessions/cancel-pending`
with its `requestKey`.

The chat gateway and session executor can be different machines. A cron job
uses the conversation's existing session and history. Its target must match that
session's assignment; changing a job must not silently move or fork the
conversation. Reassign an existing conversation explicitly before targeting
another executor.

Cron definitions are shared workspace records with one explicit target machine
per job. Cloudflare keeps the durable schedule; the assigned native machine runs
the model and tools.

The native executor holds its local process lock and reconciles an interrupted
predecessor before resuming the same logical turn. Persisted checkpoints,
history, usage and control receipts prevent successful work from being
silently repeated after lost responses.

Cloud mode does not start a local authoritative application SQLite store.
Machine credentials authorize only machine-scoped operations. Workspace tool
calls additionally carry a verified running execution reference.

Chat resets are delivered to the assigned executor, including when a different
machine handles the chat connection. The executor closes predecessor background
resources before running reset hooks. An active predecessor finishes its
`afterTurn` lifecycle before reset hooks and the successor's `beforeTurn`.

## Local credentials and owner changes

Secrets remain on their native machine. A request-secret form cannot save a
credential on gateway A and resume a session assigned to executor B. Set the
credential securely through the existing CLI on B, then send an ordinary
continue message. No secret-value relay through the cloud is provided.

Adding or removing an owner changes the local owner list only. An authorized
owner must separately update the connection's cloud actor policy. A local owner
removal is not confirmation that cloud access has been revoked.

## Import and responder handover

Follow [the import procedure](./cloud-import.md). A retained archive is not an
operational migration. Normal application state must have a verified active
mapping, and unknown or unsupported source records must block activation.

Keep the old responder paused during the separately approved handover. Do not
run two chat responders for the same connection while changing authority.
Keep the source backup until the owner accepts reconciliation and the rollback
boundary.
