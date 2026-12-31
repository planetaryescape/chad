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
launch path. `chad-desktop.service` supervises the gated candidate in the Rex tab
`Chad · desktop runtime`. The live container is `chad-desktop-20261129`, now
gated candidate `b079ad3b97317715d6b365f7dfdd523cf01749b9c9a6c5e033ae2941797c0c2a`
from the same immutable image `fc92b...`, with the separate
`chad-cloud-data-20261220` volume and a machine-only cloud credential. It keeps
hostname `28d792329d5a`, the same volume and mounts, and the same environment
except the cloud URL relay and guard configuration. Machine ID `nix-desktop`,
workspace `personal` and model credentials are retained.

The original stopped container is preserved as
`chad-desktop-20261129-pre-isolation-20261228`; old state, unit and helper
backups are preserved. `chad-desktop-local-rollback-20261220` and its
`chad-desktop-data-20261129` volume are also retained. Do not start either
stopped responder alongside the live one. After release, rollback requires
reconciliation of new cloud work, not merely a service restart.
The stopped cloud executor before the feedback fix is retained as
`chad-desktop-cloud-pre-progress-20261220`. It shares the live cloud volume and
must not run alongside the replacement.

OpenCode and Claude Code retain their existing `chad` connection names and now
use the cloud `/mcp`. OpenCode discovery and an actual task read passed; Claude
Code connection health passed. Browser dashboard sign-in remains disabled
separately.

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

At that database release, the credential services were not yet wired to HTTP
or MCP, and no active client credential or executor/admin grant was issued.
Runtime authentication and the expanded MCP surface are now deployed through
the scoped release below; see `cloud/src/auth/README.md`. Hosted Amp discovery
is verified, client `amp-cloud-personal` is issued, capability enforcement is
active, and executor isolation is live. Run the metadata-only inspector from `cloud/`
through the repo flake with `ALCHEMY_PROFILE=default` and
`bun scripts/inspect-workspace-schema.ts`; never print deployment state or
credential values to inspect migration status.

### Scoped client release and executor isolation, 28 December 2026

- **Deployment:** The scoped release through `cloud/alchemy.client.run.ts`
  applied exactly three updates under the approved plan/apply guard:
  `DashboardBuild`, `ChadCloudPool` (17:40:23 local, 15:40 UTC) and `PublicApi`
  (17:40:38 local, 15:40 UTC). There were no database, migration, recording,
  create, delete or replacement changes, and no CI wait was required.
  Post-release endpoint verification used the actual MCP protocol `2026-07-28`
  and an owner-authenticated `POST /mcp` through the existing private gateway.
  `tools/list` returned status 200 with 71 tools, including Workspace
  `memorySnapshot`, Executor `session_create` and Admin `machine_status`. A
  read-only `tools/call` for `machine_status` on `nix-desktop` returned 200
  success. Tools for secret client issue, rotate and revoke and native
  execution claim were absent. This is deployed owner-endpoint evidence, not
  the final application call through Amp. Evidence log:
  `chad-deployed-mcp-2026-check-v2-20261228.log`.
- **Policy:** A separate Cloudflare Access service token
  `d5dc610b-58f2-492b-9470-84f1a7a39613` and policy
  `a2ec4aa1-ddc8-43c0-8229-be0a467c51de` were created and verified under the
  existing application; the old gateway policy is unchanged. Post-release
  Access metadata inspection succeeded: both policies contain service-token
  includes only, with no exclude or require rules. Worker bindings contain no
  Cloudflare API credential; `ALCHEMY_CLOUDFLARE_ACCOUNT_ID` is plaintext
  account-ID metadata only, and current secret bindings are limited to the
  cluster gateway, owner API and GitHub token. The new identity does not
  bypass policy or reuse the owner key.
- **Credentials:** Guarded Resume V2 completed with exit 0 using the existing
  service token and policy IDs. It rotated only the new unused service identity
  secret once, succeeded at public readiness, issued `amp-cloud-personal` once,
  streamed secrets only over SSH stdin or the browser, and saved the Connect
  configuration. No new token or policy was created, and the old gateway
  policy remained unchanged. An earlier local resume attempt aborted before any
  Cloudflare call because its browser tab was closed, so it made no rotation;
  recovery reused the same identity and bounds. Independent owner API metadata
  after issuance returned `200` for client `amp-cloud-personal` with exactly
  three grants: `Workspace`, `Executor` and `Admin`. Executor and Admin are
  bound only to machine ID `[nix-desktop]`; expiry is within 364 to 366 days,
  `revoked` is false, and metadata contains no credential, hash, secret or
  token fields. The public `/mcp` URL, client name and one-year expiry are
  unchanged, as is machine ID `nix-desktop`.
- **Discovery:** Hosted Amp Manage Chad shows Chad with 71 tools loaded and
  enabled, heading `Chad` not in Multiplayer, and the switch unchecked. Hosted
  Amp cloud supports the deployed `2026-07-28` profile. The earlier CLI legacy
  inference about cloud support is resolved, no legacy MCP adapter is needed,
  and the deployed server is unchanged. Legacy root SDK 1.32.2 direct
  `initialize` still returns 400 because that direct client uses the legacy
  profile; this is a separate installed-CLI limitation, not a hosted cloud
  limitation. Discovery is complete and proves the authenticated client
  bundle. `amp mcp remote check chad --personal --json` independently returned
  `ok` with 71 tools, and remote tool metadata includes read-only
  `machine_status`. A private local Amp verification turn could not discover
  the hosted tool and returned `unavailable`; no application call through Amp
  is claimed. The eight local MCP configurations remain unchanged. Evidence:
  `chad-amp-readonly-turn-20261228.jsonl`.

Executor egress isolation is applied and verified live, not local only. The
unit uses `XDG_STATE_HOME=/home/guidefari/.local/state/chad-isolation-runtime-20261228`;
the host read-only gate control directory is
`/home/guidefari/.local/state/chad-isolation`. The host rootless helper verified
the candidate network namespace differs from host and exact iptables and
ip6tables rules before atomically writing marker V2 with boot ID, network
namespace inode and PID1 ticks. The container has `CapEff=0`, `CapBnd=0` and
`NoNewPrivs=1`. The gated controller owns the TLS relay on port `18443` in the
foreground Rex tab `Chad · desktop runtime` with scoped cleanup; there is no
standalone legacy relay. The only network exceptions are private
`100.110.29.82:18443`, DNS `169.254.1.1:53` and loopback; CGNAT, RFC1918,
link-local, ULA and host control are denied. The relay forces machine identity
and rejects client, Cloudflare Access, browser and forwarded-host traffic.

Before-and-after controlled restart checks denied Rex desktop
`100.125.158.72` IPv4 and Mac `100.77.12.83` TCP 443, previously reachable;
denied host `100.110.29.82` TCP 443 and 9447; denied port 49374; and denied IPv6
Rex TCP with strict ip6 rules. Public `api.openai.com`, `api.anthropic.com`,
Discord and `executor.sh` TCP 443 remained reachable. Asphodel at
`127.0.0.1:7720` remained reachable through the bridge auto-attached to the new
namespace. Machine-authenticated activity and current-incarnation attempt
metadata returned `200`. Exact firewall and marker checks passed again after
restart with fresh PID1 ticks; the prior ready marker stayed stale while
starting, and the Node gate released only after the new rules marker. The
marker boot ID stayed unchanged for the current boot. Published host loopback
ports 4101 and 8788 remained reachable. Browse CLI 0.1.5 status matched baseline
(`relay: false`, `setup: false`, no active browser); no Chromium executable was
on PATH, so fresh Chromium sandbox execution was not tested or claimed. No
sandbox flags were weakened, and no Rex, global tailnet or Moor policy changed.
The existing model, Discord and Executor connections and legitimate runtime
credentials were retained. The earlier empty Cloudflare catalog result for the
same preserved volume is unchanged; future app linking is not guaranteed.

The initial guard handover caught a real Podman normalization that caused
verification refusal. The old container was restored temporarily, then the
normalization was fixed and tested. The initial gated app never started because
the mounted `gate.js` name-check failed; that exit 0 was not a security bypass.
The source and bundle fix has a Node-subprocess regression showing the old build
0 and the new refusal 1. The healthy guard currently reports 2 network tests and
0 failures.

Validation evidence at handover: the final full cloud check passed typecheck,
lint and format with 59 files and 196 tests; log:
`chad-final-cloud-verification-v2-20261228.log`. Root validation passed 2 files
and 10 tests, and root full typecheck passed. These are executed results, not
inferred counts.

For operations, the existing launcher refuses an exited canonical Rex pane.
Explicit stop and start requires fresh inspection and closing only your own
inactive pane before starting. Do not use Rex restart or a global reset as a
workaround. See [the auth boundary](../cloud/src/auth/README.md) for the full
credential and isolation contract.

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
second dispatcher for a turn. Dispatchers settle only reservations they acquired;
another dispatcher's reservation may still have a provider request in flight.
A restart leaves inherited reservations intact rather than resending or guessing
their result. The owner can reconcile a Reserved or Unknown result through
`/api/persistence/notices/resolve` with provider evidence. A process that knows its
send succeeded retries the acknowledgement, never the send.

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

### Phone Workspace sign-in

`GET /workspace/connect` shows an owner-authenticated approval page. The phone
supplies a new `phone-UUID` client ID, name, credential hash and short approval
deadline. Only explicit same-origin form approval registers that hash in the
existing client-credential store. The app generates and keeps the secret in
Keychain before opening the browser. Compare the app's approval code with the
page's code; it identifies the credential verifier being approved.

Approval grants Workspace only, with a one-year credential lifetime. It never
grants executor, administration or recording permissions. Registration is
insert-only and retry-safe: replays cannot overwrite, rotate, extend or revive
an existing credential. The owner can revoke it through `/api/clients/revoke`.
There is no separate phone Access service token or pending cloud request table.
The app verifies its saved credential with a read-only catalog request before
marking itself connected, including after interrupted approval.

Build the app with `CHAD_WORKSPACE_URL` set to the direct cloud origin. Live
Access must allow owner browser sign-in on the dashboard and approval routes,
and let client API traffic reach Chad's authentication without a service token.
Chad still rejects missing, incorrect, expired and revoked Workspace credentials.
This code does not change Access policy. Review the deployed route/policy plan
before approval; do not bypass all application routes or give the phone an owner
credential. Test signed-in edits with the desktop offline before calling the
direct-access transition complete.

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

New executors can request owner approval without receiving an owner key:

```sh
chad worker join --url https://YOUR-CHAD-ORIGIN --name laptop --capability todos
```

The command prints an eight-character code and a `/workers?pair=CODE` link.
Sign in to that dashboard as the owner, compare the displayed code, name and
machine ID with the request you started, and select the plugin permissions to
approve. Names and IDs are self-reported. No permissions are selected by default;
an executor can join with no approved plugins. Approval alone does not establish
readiness. The Workers page separates approval, reported readiness and fresh
contact, and offers drain/resume and confirmed revocation.

The worker saves its own identity and private credential under `CHAD_DATA/state`
before making a request. `worker-pair.json` is pending enrollment; `worker.json`
is completed executor enrollment. Both use owner-only file permissions. Retrying the
same command after interruption reuses the pending identity, including after a
lost collection response. Denied or expired requests retain their private local
state for explicit recovery rather than silently switching identities. Do not
publish these files or delete them to work around uncertain enrollment.

Connector enrollment uses the same flow with an explicit connection tenure:

```sh
chad worker join --url https://YOUR-CHAD-ORIGIN --name hetzner --role connector --workspace personal --connection discord --generation 2
```

Choose the generation from the reviewed ownership or transfer plan; it is never
inferred as the latest generation. Connector requests accept no plugin
capabilities. The owner reviews and approves the exact workspace, connection
and generation. Collection saves `state/connector.json` instead of `worker.json`
and installs one connection-scoped client credential with a 365-day lifetime.
Retries retain that credential and expiry, including after revocation. The
machine cannot authenticate as an executor or read tasks, notes or admin APIs.
Enrollment does not configure or transfer connection ownership. The Workers
registry distinguishes connectors from executors, offers revocation for both,
and does not offer executor drain controls for connectors. Authorized connector
policy refreshes update last contact; fresh contact is not provider readiness.

The CLI must run from the owner's shell with the daemon stopped. Existing
explicit cloud environment settings take precedence at daemon startup and are
refused by `worker join` to avoid enrolling an unused second identity. Unreadable,
corrupt or pending enrollment fails closed instead of starting local-authority
mode. A connector-only enrollment also refuses `chad serve` local fallback.
Start the appropriate executor or connector runtime after successful enrollment.

Executor pairing requires migration 0013; connector pairing also requires 0020.
Both require API reachability for the public bootstrap
and private status endpoints. An edge policy that accepts only Access service
tokens still blocks enrollment before Chad receives it; deploying this code
does not change that policy. Owner review/approval remains authenticated and
same-origin. Requests expire after ten minutes; intake is bounded globally to
ten new requests per minute and twenty active requests.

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

The registered `capabilities` are the owner's approved plugin names. A process
reports its current readiness separately through `/api/machines/capabilities`.
Plugin claims require both approval and readiness; reporting a new plugin does
not grant permission to run it. A new process incarnation clears readiness and
must report it again before claiming plugin work.

Owners and clients with Admin permission for a machine can pause new claims with
`POST /api/machines/set-draining`: pass `machineId`, the listed machine's
`expectedRevision`, and `draining: true`. Existing attempts can checkpoint and
finish; pending work stays assigned and is not replayed elsewhere. Draining
survives reconnection and readiness reports. Resume with `draining: false` and a
fresh revision. A stale revision returns a conflict, so reread before deciding
whether to retry; neither setting can reactivate a revoked machine.

The native daemon selects cloud mode when these variables are configured:

- `CHAD_CLOUD_URL`: HTTPS public API origin. HTTP is accepted only for localhost.
- `CHAD_CLOUD_MACHINE_ID`: the registered identity.
- `CHAD_CLOUD_MACHINE_TOKEN`: that machine's credential, never the owner token.
- `CHAD_CLOUD_WORKSPACE_ID`: the explicitly selected workspace for plugin state.

Partial configuration fails closed. With no explicit cloud configuration and no
saved enrollment, the existing local daemon mode is unchanged.

A machine that also runs chat ingress sets:

- `CHAD_CLOUD_CONNECTOR_CONNECTIONS`: comma-separated configured connection IDs.

Omit this list, or leave it empty, for an executor-only machine. It starts no
Discord adapter, even if its volume still contains an old connection token.
The executor discovers its permitted connection IDs and owner IDs through the
machine-authenticated `POST /api/connections/machine-context` endpoint. Discovery
includes explicitly approved producers, new-conversation targets, older pinned
sessions and assigned Discord cron work. It returns no provider credentials and
grants no additional operation authority. Every operation still checks the
current cloud policy. Failed metadata refreshes clear the cached discovery
state and pause readiness rather than retaining a stale owner list.

An executor-only process runs plugins, model turns, local settings/admin commands
and reset hooks without a provider credential. Reads, progress, plugin sends and
final answers use the durable cloud chat/notice protocols; a separate connector
must dispatch them. Local connection changes are refused in this mode, before
checking or writing provider credentials. Model login and other sensitive input
remain local to the executor. Reset discovery carries the cloud-stored thread
kind through the predecessor chain, so it does not need a provider lookup. A
reset without a known kind stays unclaimed while other ready resets continue.

The owner must designate each connection through
`POST /api/connections/configure`, including its workspace, connector machine,
connection ID, allowed actor IDs and expected policy revision. Local
configuration alone grants no cloud connection authority.

Set `targetMachineId` to choose the executor for new conversations separately
from the connector. Omit it when editing an existing policy to keep that choice;
explicit `null` restores the combined connector/executor default. The target
must be registered and not revoked. A scoped Admin client needs permission for
both the connector and the selected executor. An offline target can receive
queued work; it is never replaced by the connector just because it is offline.
Changing the default does not move existing sessions. Conflicting cron targets
block first admission instead of selecting a different executor silently.

Set `producerMachineIds` on that policy to let registered executors queue
notices independently of connector ownership. This list is separate from
`targetMachineId`: choosing where new conversations run does not grant outbound
permission or revoke an older conversation's executor. Omit the list to preserve
it on edits; send `[]` to remove all explicit producers. An Admin client must
administer every machine it adds. The original connector retains its existing
combined-runtime permission only during ownership generation 1. Later tenures
require explicit producer approval, even if the original machine returns.

Executors use `owner: { _tag: "Producer", workspaceId, machineId }` on notice
record-intent, clear, get and list requests. Their machine credential and notice
scope must match that identity. They cannot read another machine's notices,
create workspace-scoped notices, reserve delivery or acknowledge sends through
this permission. The store checks approval and machine revocation again in the
same SQL statement that inserts or updates an intent, so a stale authorization
read cannot admit a write after removal. Existing intents remain for the
designated connector to deliver or for the owner to reconcile. A native executor
without a local connector queues its reply without calling the provider.

The independent connector protocol accepts a dedicated client credential with
`{ _tag: "Connector", workspaceId, connectorId, connectionIds }`, sent with
`x-chad-client-id` and its bearer token, without a machine-identity header. This
grant permits allowlisted intake, the connection's `key-value-store` resume
shard, and reading, reserving and acknowledging existing notices for those
connections. It grants no task/note access, executor work, policy changes,
plugin data, notice creation or manual uncertain-delivery resolution. The
persisted connection designation must still match the grant's connector ID;
granting access does not transfer ownership. Conflicting connector identities
for one intake address fail closed. Expiry, rotation and revocation use the
existing client credential lifecycle, independently of machine credentials.
The development branch includes the standalone `chad connector` runtime below.
Connector enrollment is not implemented yet; existing combined machine operation
is unchanged.

Connection persistence and notice delivery also check `ownershipGeneration`.
An absent generation in an owner address or Connector grant means 1, never the
latest generation. Persistence requests must match both the stored connector
and generation; a client cannot claim another generation than its grant.
Legacy machine credentials cannot select a later generation. SQL reads and
mutations repeat the ownership predicate, including resume inserts/updates and
notice reservation/acknowledgement, so a stale authorization read cannot write
after ownership changes. Stored resumes and queued notices remain intact.

Intake derives ownership from the authenticated Connector grant, including its
generation. Ambiguous grants for one connection fail closed. Machine credentials
remain generation 1; an incoming body cannot select a later generation. The
captured owner follows session creation and timer-target writes through to the
private session mailbox. Admission checks ownership, connector revocation and
the actor allowlist before replay and in the final D1 commit. A delayed old
message cannot create a session, queue work, steer, stop or reset after ownership
changes. Ownership is authorization context, not provider-event identity, so a
new connector replaying an accepted message gets the original receipt rather
than duplicate work. Existing sessions stay with their assigned executor.

Connector clients can read the canonical conversation through
`POST /api/connections/current` and claim the existing local command kinds
through `POST /api/connections/commands/claim`. Both derive the connector and
generation from an unambiguous authenticated grant. Command inserts repeat the
captured ownership predicate, and an authorized replacement replaying a claimed
provider event gets `claimed: false`; changing its actor, thread or command is
rejected. A claim grants no executor, plugin, Workspace or admin authority.
Scoped clients cannot run secret continuation or executor reset hooks. Legacy
machine commands and machine-local secret continuation stay generation 1,
including their SQL writes. Executor-owned plugin, reset and timer operations
remain separate from connector authority and use the session assignment. Trusted
timer/import operations resolve the current owner; connector-originated mapping
writes keep the captured owner instead of silently upgrading it on retry.

The development branch exposes owner-only `POST /api/connections/transfer`.
It requires a stable `operationId`, exact `expectedConnectorId`,
`expectedOwnershipGeneration`, `expectedPolicyRevision`, replacement
`connectorId`, workspace/connection IDs and `previousConnectorStopped: true`.
Stop the old responder before making that attestation: Cloudflare cannot recall
a provider call already in flight. The replacement must be registered and not
revoked, and the policy must name a non-revoked executor approved as a producer.
Outstanding notice or chat reservations block transfer until reconciled.

One D1 transaction records the immutable transfer receipt, preserves resume
records and advances ownership by one generation. Replaying identical input
returns that receipt; another payload or stale ownership conflicts. Pending
deliveries, unknown outcomes, message receipts and existing executor assignments
remain unchanged. Unknown outcomes never become new sends. Subsequent policy
edits require the new connector ID and `ownershipGeneration`. Connector clients
cannot transfer ownership. Connector enrollment and the approved live handover
remain unfinished; no deployed connection generation has changed. Do not
manually change ownership rows or issue later-generation credentials as a workaround.

The delivery module can discover existing intents across all executor and
workspace scopes through `POST /api/persistence/notices/deliveries`. Supply the
designated `owner`, `connectionId`, `phase` (Pending or Reserved), `limit`, and the
returned composite `next` cursor as `after`. Scope kind, scope owner and key
jointly identify a cursor, so matching notice keys on two machines do not hide
either notice. Each page uses one authorization read and one indexed data read.
The module reserves Pending intents through the existing notice store, posts
through an injected provider, and persists Delivered or Unknown outcomes. It
retains lost acknowledgements in memory while the process lives; a process loss
leaves a durable reservation for explicit reconciliation. This is not yet a
running Hetzner service, and no bot credential or responder has moved.

Ordinary chat operations have a separate typed contract alongside notices:
`POST /api/persistence/chat/enqueue`, `get`, `deliveries`, `reserve` and
`complete`. This subset covers post, edit, delete, fetching a message,
reading thread details, thread openers, bounded history pages and attachment downloads. An executor
must supply its whole running execution reference and a target proved by
admitted intake or a trusted timer mapping.
Producer approval alone does not authorize arbitrary conversations. D1 checks
the assignment, incarnation, running attempt, actor policy and producer approval
at reads and writes, including reservation and result publication.

Each operation ID has immutable arguments. A single connector can reserve it;
repeating a reservation never grants another provider call. Completion requires
the reserving connector's ownership generation, and replaying the same result
does not change it. The native `ChatDelivery` module disables adapter retries,
checks that results match the requested message and thread, and retries lost
completion acknowledgements without repeating provider calls. Interrupted
writes remain Unknown; process loss leaves Reserved records intact. Provider
failures cross the boundary as classifications and retry hints, without causes
or private provider details. Delivery pages use a workspace/connection/phase/ID
index and bounded keyset cursors.

An additional allowed owner's steering can use the same running attempt only
when its control has a matching connector admission receipt for that conversation.
An executor-created control alone grants no chat access. Reads and writes
recheck the current actor policy, so removing an owner also removes that access.

History reads return at most 20 messages in the requested direction, with an
exclusive provider-message cursor. The connector reads one extra message to
decide whether another page exists, and shortens pages at whole-message
boundaries to fit the 32 KiB result limit without truncating text. A single
message exceeding that limit fails explicitly. Results preserve the
parent-channel opener of a Discord message thread and the in-thread starter of a forum post. Missing
openers remain absent. Both cloud and executor boundaries reject duplicate
messages, echoed cursors, unrelated threads and invalid continuation cursors;
an invalid provider read becomes a redacted InvalidResponse result.

Attachment downloads name a provider thread, message, normalized attachment ID
and byte limit, up to 25 MiB. The connector fetches the actual message and
attachment before downloading. It permits the admitted conversation, or its
verified parent-channel opener only; it rejects unrelated parent messages.
Streamed bytes cannot exceed the requested limit, even if provider metadata is
missing or wrong. Empty files remain valid.

The connector uploads binary bytes through `POST /api/persistence/chat/media/upload`.
The `x-chad-chat-media` header contains URI-encoded JSON with the captured owner,
operation address, reservation ID and `{ sha256, bytes }` reference. R2 verifies
the checksum and exact length, and stores immutable objects in the private
`ChatAttachments` bucket. Completion cannot publish a reference before its
matching object exists. Uploads recheck execution and connector authority after
storage; a concurrent revocation can leave an unreachable object, never a
readable completed result. There is no public URL or automatic object pruning.

An executor retrieves a completed file through
`POST /api/persistence/chat/media/content`, supplying the operation address and
its running execution reference. Cloudflare rechecks authorization after the
object read, before returning bytes. The native reader verifies streamed length
and checksum against the completed result, including when HTTP uses chunked
transfer without Content-Length. Connector credentials cannot read this route.
These retained operational copies are not a verified backup or restore process.

Outbound posts stage private immutable files before enqueue. File identities
bind the operation ID, running execution, conversation, index, checksum and
length. Cloudflare checks current producer authority before and after upload,
then verifies every object before publishing a deliverable intent. A partial
upload cannot send a caption without its files. The relay accepts at most ten
files totaling 25 MiB per post; the provider can impose a lower limit.

Only the current connector's exact reservation can read outbound file bytes.
Cloudflare rechecks authority after the object read. The connector verifies
every file before invoking the provider, preserving names and content types.
Failed preparation records a denied failure without a provider call; an
interrupted send remains uncertain. Lost completion acknowledgements retry
neither file downloads nor provider sends. Staged objects have no public URLs
and no automatic pruning; they are operational copies, not verified backups.

The native executor client submits caller-owned immutable IDs, retries only
idempotent HTTP intent/read requests and waits for the connector's result. It
rejects a response for another request, conversation or lifecycle state. A
one-minute wait ending without a result reports Unresolved; it does not cancel
the intent, prove that no send happened or allocate a replacement. Reconciliation
uses the same ID and arguments while the execution remains authorized.

The combined machine connector runs ordinary-chat dispatch alongside ingress.
Native turn preparation, initial attachment-message reads, file downloads,
thread openers and steering attachments use execution-bound cloud operations
when the cloud connector is configured. Turn hooks receive the cloud-fetched
message and thread kind. The binding is explicit because initial reads happen
before the turn's active session exists. Progress posts, edits and deletes use
the same durable transport and check the current execution gate on each call.
A failed cloud operation never falls back to a local provider connection.
History and thread-detail reads share this client but are not yet wired into
every executor caller. In-turn plugin Chat resolves the calling session's current
execution and admitted source on every call, including when a stream is consumed.
Missing, stale or expired turn authority fails with a typed error; it never
selects background authority. Background plugins use `Plugin.Announcements`
for immutable text events; raw background Chat fails with Forbidden instead of
using a local provider adapter. The relay refuses thread creation, user lookups
and interaction follow-ups with typed
Unsupported errors rather than dropping content or using a local token.

`POST /api/persistence/notices/announce` accepts a plugin event only from its
approved producer machine, with that plugin capability and an allowlisted actor
on the connection. D1 checks those approvals again at insertion. The machine,
plugin and event ID identify one immutable text/destination pair; retries return
the existing notice, including after delivery. Generic condition-notice calls
cannot clear or reopen these events. Success means durable cloud acceptance,
not provider delivery. The connector uses the existing reservation and result
acknowledgement protocol, so uncertain sends remain visible without automatic
resends. Revoking a producer prevents new acceptance without discarding events
already accepted for delivery.

Sentry saves a title-free announcement checkpoint atomically with each newly
accepted alert. Activation and duplicate-webhook recovery retry that same event
until cloud acceptance, independently of automatic investigation settings.
Historical receipts without a checkpoint do not replay old alerts. The local
daemon's publisher remains synchronous and best-effort; only cloud mode provides
immutable-event deduplication across lost acknowledgements.

Cron saves each pause announcement with the disabled job before publishing it.
Plugin activation and an independent recovery pass retry the same event ID,
text and original destination until acceptance. Clearing an accepted checkpoint
rereads the job and uses its revision, preserving owner edits made during the
handoff. Pending announcements block job deletion and cross-machine retargeting;
older clients that omit the checkpoint field preserve it. Historical paused
jobs without checkpoints remain silent.

`/status` uses the existing execution queue, so it runs on the conversation's
assigned executor and waits behind active work. Its reserved command payload
cannot be admitted through the generic session API or write model history.
The executor computes a redacted, bounded report without starting an agent.
Completion commits the report's immutable delivery notice in the same D1
transaction; replaying completion cannot enqueue another response. Stop/reset,
producer revocation and actor removal suppress output. A normal message arriving
during a status command stays queued rather than becoming a discarded steer.

`/safe`, `/safe on` and `/safe off` use the same queue and run on the assigned
executor. Other arguments become a state query and are not uploaded. Explicit
on/off requests set the desired state, so replay does not toggle it. The executor
rechecks the running attempt, producer and actor approval, assignment and Stop
state inside its existing settings queue before changing local safe mode.
Once the consistency-critical switch starts, a later revocation cannot undo
that local change; completion still rechecks permission before publishing a
reply. A state query reports that executor's state, not a workspace-wide mode.

`/model` also runs on the assigned executor through this queue. The connector
parses supported settings before admission; invalid syntax gets a deduplicated
usage reply without uploading its arguments. Changes recheck authority after
acquiring the executor's model-settings lock and after trial requests, before
storing settings. Cloud commands use existing credentials only: they neither
start nor join interactive login. A missing Codex login directs the owner to
run `chad login` on that executor; login codes stay local.

Model files each save atomically, but a hard kill can interrupt a change between
files. A reconciled command therefore never repeats a model mutation, which
could overwrite a newer local edit. It reports the uncertainty and asks the
owner to inspect `/model` before retrying. Read-only `/model` can run again and
shows the settings actually loaded from the executor's volume. Completion and
response delivery retain the same immutable acknowledgement rules as `/status`.

`/mention` uses the command queue too, but Cloudflare owns its policy. The
connector imports its existing no-mention channels once before accepting events;
later starts never overwrite cloud edits. Each channel change updates a separate
policy record and saves its result atomically. A reconciled attempt returns that
original result without overwriting a later change. Ingress reads the cloud
policy for unmentioned ordinary-channel messages and retries rather than using
a stale local list when the policy cannot be read. Direct messages, threads and
explicit mentions retain their existing routing rules.

The command captures whether a conversation existed before admission, so a first
query does not describe its own newly created session as a prior conversation.
Cloud-mode `chad channel add/remove` refuses local writes and directs the owner
to `/mention`; the same guard applies offline, including damaged enrollment.
Local-only daemons retain their existing channel commands.

### Independent communications runtime

`chad connector` runs the existing Discord gateway, cloud resume store, ordinary
command intake, notice delivery and chat-operation dispatcher without constructing
an executor, model services, plugins or an application database. The bot token
stays on this host. Executors can start separately without bot credentials.

`CHAD_CONNECTOR_CONFIG` names a private JSON file containing `url`, `workspaceId`,
`connectorId`, `clientId`, `token`, `ownershipGeneration` and `connectionId`.
Use the `state/connector.json` produced by enrollment, with owner-only permissions.
Provide the local bot credential through `CHAD_CONNECTOR_BOT_TOKEN`; an existing
private configuration file may instead include `botToken`. The environment
value takes precedence. Neither enrollment nor Cloudflare receives the bot token.
`token` is the connection-scoped client credential, never an owner or machine
credential. The runtime requires an explicit generation and a matching existing
designation; starting it does not enroll a host or transfer a connection.

The runtime reads the actor allowlist from
`POST /api/connections/policy` at startup and refreshes it while running. That
endpoint derives ownership from the scoped grant and repeats the generation
check in its SQL read. No local owner or channel list becomes authoritative.
Fresh connections initialize an empty mention baseline once; existing cloud
mention settings are retained. Each admitted operation still checks cloud policy
independently. A cloud 401/403 closes the runtime and its gateway rather than
leaving a revoked sender running. Temporary failures of one delivery stream do
not cancel sends in the other stream.

Ordinary slash commands, text commands and the Stop button retain their cloud
routes. Secret, one-time and OAuth controls never open forms here, and submitted
values are discarded without cloud storage. An owner clicking an unsupported
control receives a generic executor-local handoff message. Plugin-specific
controls are not forwarded yet. Secrets, one-time values and OAuth submissions
remain executor-local; this protocol adds no durable secret-input relay.

Complete enrollment and the separately approved owner-transfer operation before
the live Hetzner handover. Do not start this runtime alongside the current
responder for the same connection.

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
