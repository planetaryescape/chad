# Cloud backend implementation progress

Design: [approved cloud backend spec](./cloud-backend-spec.md).
Status: approved live handover released on 20 December 2026. Cloud application
state is authoritative; the Nix desktop runs the cloud-backed executor.

## 20 December 2026: approved regional API placement experiment

After the native wake-up measurements, the owner separately approved testing
and deploying public API execution nearer the Western Europe database, provided
the plan changed no data, schemas, credentials, bindings or resource identities.

Source `c2fc326` adds only `placement: { region: "aws:eu-west-1" }` to the
existing Alchemy PublicApi declaration. The cloud static gate and all 136 workerd
tests across 41 files passed. The plan and deployment updated only PublicApi:
the private pool, D1, migrations, dashboard assets and every binding were noops.
Deployment followed an idle-session check. The existing Alchemy state was backed
up privately, then state-file permissions were restored after deployment.

Live settings report targeted placement in `aws:eu-west-1`. Requests still enter
`JNB`, but `cf-placement: remote-LHR` confirms execution moved to London.
The D1 identity remains `c47483f1-de8d-4236-8774-448aed2068fc`. Owner reads and
native machine-authenticated reads both work, and the same connected machine
still reports its nine capabilities. The native container stayed healthy on its
original boot, without execution pauses or delivery/status warnings.

The exact same read-only snapshot request returned revision 632, 67 records,
cursor 66 and 599,021 response bytes both before and after deployment. Two
baseline reads took 2.036 and 1.774 seconds; after placement they took 1.716 and
1.413 seconds. The two-read average fell from 1.905 to 1.565 seconds, about 18%.
Simple machine-list reads averaged 465 milliseconds before and 386 after.
These small samples show lower request latency, not an established full-turn
speedup. Admission/history round trips, repeated history transfer and model
latency remain separate optimization targets.

Private baseline, fixed-request probe results, live settings and state backup
are under `~/.local/state/chad-placement-rollout-20261220/`.

## 20 December 2026: executor wake-up and startup timings

The owner approved measuring and reducing admission and history-loading overhead.
Source `27a9391` signals the local executor immediately after durable Discord
admission, independently of receipt I/O. Pending signals coalesce, cloud authority
checks remain intact, and the two-second recovery poll remains. Clock-controlled
scenarios cover both wake-up and missed-signal recovery without duplicate work.
The static gate, all 267 non-image tests and all eight image scenarios passed.

After separate rollout approval and idle checks before and after stopping, the
tested image `localhost/chad-desktop:discord-wake-27a9391` replaced the native
executor. The prior container is retained, stopped, as
`chad-desktop-receipt-before-wake-20261220`. Environment and data-volume identity
are unchanged; the cloud Worker and database schema were not deployed.

The fresh owner message received a receipt in 757 milliseconds. The same message
became working status with Stop, then disappeared before the final reply. The
request and attempt finished, the correlated answer notice was Delivered, and
the runtime did not restart or log receipt, status or notice errors. This short
turn had no observed progress-text edit.

Native timings measured admission at 3.968 seconds, claim at 2.004 seconds and
history restoration at 3.270 seconds. Two snapshot requests returned 131 encoded
records totaling 837,387 bytes, taking 1.804 and 1.462 seconds. Local decoding
added only a few milliseconds. Persisted message-to-admission time was 4.146
seconds and admission-to-claim was 3.802 seconds. The full reply took 62.790
seconds, so this run does not show an end-to-end latency improvement.

Read-only placement diagnostics found no public-Worker placement configuration,
D1 running in `WEUR`, and incoming requests routed through `JNB`. Two simple
machine-list reads took 476 and 453 milliseconds. Worker/database proximity is a
candidate to investigate before adding a history cache, not a verified cause or
an approved infrastructure change. Private rollout and measurement evidence is
under `~/.local/state/chad-wake-rollout-20261220/`.

## 20 December 2026: Discord feedback regression

The owner reported that a Discord request had no acknowledgement while the
executor performed a long turn. Discord history and cloud execution confirmed
receipt and ongoing work, but no visible status. The old local executor opened
a status message before work; the cloud executor had omitted that path.

Restored the existing status message and Stop button for cloud turns, with
redacted progress and cleanup on completion or scope interruption. The native
regression verifies acknowledgement before the model stream, redacted edits
while the turn is still running, and cleanup on completion and interruption.
Disconnecting progress forwarding made that regression fail; restoring it passed.
The full static gate, all 265 non-image tests and all eight image tests passed.

After the original turn posted its answer, rollout verified the session was idle
both before and after stopping the previous executor. The replacement uses the
tested image `localhost/chad-desktop:discord-progress-9427cdd`, the same cloud
volume and machine credential, and fresh supervisor state. The previous cloud
container is retained as `chad-desktop-cloud-pre-progress-20261220`; the original
SQLite rollback copy is unchanged. Neither rollback container may run alongside
the live executor. Private rollout receipts are under
`~/.local/state/chad-progress-rollout-20261220/`.

The first owner verification message received a real Discord reply, but exposed
a separate delivery race and runtime restart. Per-turn final answers created a
second notice dispatcher with the same machine scope. The main dispatcher could
mark that dispatcher's active reservation Unknown, making the sender's Delivered
acknowledgement fail after Discord had already received the answer.

The follow-up routes final answers through the single machine dispatcher and
keeps acknowledgement retries there after the intent is durable. Its real HTTP
regression overlaps a blocked reply with the normal notice flush, loses the
acknowledgement response and verifies one post and a Delivered receipt.
Status creation also moves ahead of plugin/context preparation, not just ahead
of the model stream. The native test checks both boundaries.

The follow-up source is `64e90e2`, deployed as
`localhost/chad-desktop:discord-feedback-64e90e2` after the static gate, all 265
non-image tests and all eight image tests passed again. The idle guard passed
before and after stopping the intermediate executor. That container is retained,
stopped, as `chad-desktop-progress-before-notice-fix-20261220`. Final rollout
receipts are under `~/.local/state/chad-feedback-final-rollout-20261220/`.

The owner sent a real tool request while a read-only Discord observer watched.
It captured the status/Stop button, a progress edit, status removal and the final
reply. The container did not restart, the attempt finished, and logs showed no
fatal exit, notice warning or status error for that verification.

That check also measured 12.918 seconds from the owner message to visible
working status: 4.237 seconds to cloud admission, 2.448 seconds to claim, and
6.233 seconds from claim to status. The full reply took 34.860 seconds.
These are Discord and persisted cloud timestamps, not distributed traces; no
end-to-end trace export was configured.

The owner approved prompt receipt feedback to remove admission/history loading
from the acknowledgement path. Receipt and cloud admission run concurrently.
The receipt distinguishes received, saved and uncertain saving, then hands the
same message to the executor for working progress. Its two-second I/O deadline
and best-effort failures do not weaken durable admission. Focused scenarios
cover an admission failure/retry, duplicate intake, owner filtering, receipt-post
failure and reuse of the receipt as working status.

The receipt optimization is deployed from `df1e0c3` as
`localhost/chad-desktop:discord-receipt-df1e0c3`. The static gate, all 265
non-image tests and all eight image tests passed. The idle guard passed before
and after stopping the prior executor, retained as
`chad-desktop-feedback-before-receipt-20261220`.

A fresh owner message received its visible receipt in 836 milliseconds. That
same message acquired working status and the Stop button, showed a progress
edit, and was removed when the final reply arrived. The attempt finished and
the durable answer notice was Delivered. The container stayed on one boot, with
no fatal exit, notice warning, receipt warning or status error during the check.
The complete reply still took 35.256 seconds: receipt feedback is faster, but
cloud admission, history loading and model/tool execution are not bypassed.
Private operator and live-latency evidence is retained under
`~/.local/state/chad-receipt-rollout-20261220/`.

## 20 December 2026: approved live handover

The owner separately approved source export, cloud import, machine registration
and the responder switch. The old responder stopped before the final export.
The import reached `CompletePaused`; independent D1 reconciliation passed before
the operator released the gate to `Open` and started the replacement executor.

- Final inventory: 280 source rows, split into 196 operational and 84 historical
  rows. Graceful shutdown removed two framework housekeeping rows from the
  preflight inventory, not application records.
- Restored workspace: 78 tasks, 14 notes, 15 projects and seven tags.
- Restored execution: one real conversation, 97 messages, 42 turns, 42 prompts
  and nine steering records. The original session remains assigned explicitly
  to `nix-desktop`.
- Two synthetic coding-proof sessions remain archive-only, as the owner chose.
  The obsolete local SQLite prune mailbox was cancelled against verified source
  shutdown, not replayed.
- The archived source is byte-identical to the final 1,584,073-byte export.
  Source digest:
  `cc72a2b8f3ff3ac2dddd51ca5a9d3ba957873d3d58ad5af1dae4b0683fc94404`.
  Plan digest:
  `713cc5e6ae8152e00460a92e5eda47ffc86d8f3f6b39f0a613cbf5654726446c`.

The replacement container uses `localhost/chad-desktop:cloud-f4b22ef` and the
separate `chad-cloud-data-20261220` volume. The existing systemd user service
launches it through Nix in the visible Rex tab `Chad · desktop runtime`, with
Podman execution. Container health is healthy; the cloud machine is Connected,
all nine plugin capabilities are ready, and Discord is connected. The preserved
`openai/gpt-6.1-sol` login passed a real model trial before startup. No
post-switch Discord conversation turn was injected for acceptance.

The full local socket status reports `ready`, the preserved model login, no
standing problems and zero plugin warnings/errors. The stock `chad status`
command can report `silent` because its two-second deadline is shorter than the
cloud-backed report. An extended diagnostic deadline succeeds. Direct machine
status and reset-list reads also returned 200; reset listing was empty after an
initial startup warning. The CLI deadline remains a known operational limitation.

OpenCode's existing `chad` connection now targets the cloud `/mcp`, preserving
its credential-file reference, disabled OAuth, stateless protocol and unpooled
mode. Scoped rediscovery succeeded, and an actual connected-tool read returned
all 78 tasks. Claude Code's existing connection also targets the cloud, uses a
server/URL-scoped private header helper and passed `claude mcp list` health
verification. No new OAuth permission or consent was required. A Claude Code
tool invocation was not separately exercised.

The final API hardening deployment includes explicit receipt coverage for empty
source tables. Validation passed the cloud static gate and all 126 workerd tests
across 38 files. Live policy checks still show native D1 on both Workers and no
public hostname or previews on the private pool.

Rollback evidence and the original stopped container and volume remain intact.
The original container is named `chad-desktop-local-rollback-20261220`; its volume
is `chad-desktop-data-20261129`. Private handover evidence is retained under
`~/.local/state/chad-cloud-handover-20261220/`, with verification logs under
`~/.cache/chad-handover-*`. Once cloud execution is open, restarting the old
responder alone is not a safe rollback: reconcile cloud work first and never run
both responders on the same connection.

External Asphodel is unchanged. Browser dashboard access remains locked until
Cloudflare Access is configured; owner bearer API/MCP access works. Owner
credentials are absent from the native executor environment.

## 20 December 2026: approved infrastructure deployment

The initial deployment provisioned the new empty D1 database but stopped when
Alchemy's SQL reader rejected Drizzle's metadata directory. Added the
`DatabaseMigrations` build adapter without changing the published SQL or journal.
Its filesystem tests verify byte-identical migrations with Alchemy's actual
reader and rejection of invalid inventory, journal and stale output.

The next deployment completed with the public API, dashboard assets, D1
migrations and Cluster pool:

- Public URL: `https://chad-prod-api.guideg6.workers.dev`.
- D1: `chad-prod-workspace`, identity
  `c47483f1-de8d-4236-8774-448aed2068fc`.
- Eight migrations applied; zero registered machines, workspace tasks and
  execution sessions at the initial read-only verification.
- Owner API authentication passed; anonymous API and dashboard requests were
  denied.

Live verification also caught dashboard root resolution and an incorrectly
serialized pool database binding. The follow-up maps authenticated `/` to
`/index.html`, contributes a native D1 binding to the generated pool and
explicitly disables its public hostname and previews. Generated-pool acceptance
now checks the actual native binding and private endpoint policy.

The correction deployment succeeded, and the unchanged `prod` plan reports
`no changes`. Final read-only checks verified authenticated dashboard HTML, JS
and CSS, owner machine listing and import status, anonymous rejection on the
dashboard/API/MCP, native D1 bindings on both Workers and disabled pool hostname
and previews. The database still has eight migrations and zero machines, tasks
and sessions.

MCP uses stateless protocol `2026-07-28`: `server/discover` and `tools/list`
returned 200 and exposed 31 tools. Requests carry matching `Mcp-Method` and
`MCP-Protocol-Version` headers plus protocol-version and client-capabilities
metadata. Legacy `initialize` without that metadata is not the verification
flow for this configured protocol.

Follow-up validation passed the cloud static gate and frozen install, all 125
workerd tests across 38 files, four generated-production-pool native scenarios,
four export tests and two migration-build tests. The generated-pool scenarios
completed together in 79.13 seconds. Evidence logs are retained locally under
`~/.cache/chad-native-binding-*`, `~/.cache/chad-deploy-*` and
`~/.cache/chad-live-*`; deployment logs do not contain owner credentials.

The approved owner key stays in private, ignored `cloud/.env`; deployment state
stays in protected `cloud/.alchemy`. Neither is committed. Cloudflare Access is
not configured, so ordinary browser dashboard access remains locked. Owner
bearer authentication is available.

No live source export/import, machine registration, import release or existing
responder switch is authorized by this infrastructure deployment.

## 18 December 2026: isolated Effect compatibility

The owner approved implementation after the Plannotator review and the Asphodel
scope discussion. Chad-side memory ingestion/cache state is included; moving
the separate Asphodel backend is deferred.

Added `scripts/cloud-compatibility.ts` to build an isolated development copy
without changing the checkout's dependency installation or live volume.

Verified against released Effect 4.2.0:

- Strict-peer package installation.
- Production package build.
- Full TypeScript check.
- All 226 tests across 98 files in the existing non-image suite.

That successful run used
`~/.cache/chad/cloud-compatibility/effect-4.2.0-57CWGy/`.
The retained local log is
`~/chad-cloud-compatibility-20261218-4.log`.

Two adaptations were required:

- `Skills.parse` now handles the released YAML parser's `Result`, retaining the
  vendored parser's behavior until the actual dependency cutover.
- The session process wrapper preserves additional process-handle fields and
  redacts errors from the new `exitStatus` operation.

The first fixture omitted deployment assets, causing four fixture setup
failures; the runner now includes them. Earlier missing-build and skill-parser
failures are not counted as passing runs.

Added `proof/cloud/` for actual Alchemy entity/pool type compatibility.

## 18 December 2026: supported provider graph

Rejected Alchemy beta.88 rather than weakening peer validation: its pinned
Distilled rc.23 dependencies require Effect ~4.1.7 while its own peer requires
~4.2.0. Its transitive runtime also revealed TypeScript and `unenv` peer gaps.

The supported isolated provider proof selects:

- Alchemy, Cloudflare and Effect Cluster provider: 2.0.0-beta.87.
- Effect, Node/Bun platform packages and SQL drivers: 4.2.0.
- TypeScript: 6.0.3, separate from Chad's TypeScript 7 compiler.
- `unenv`: 2.0.0-rc.24, satisfying the preset's exact peer.
- `tsx`: 4.23.16, loading Alchemy's TypeScript bootstrap on Node.

Verified strict-peer installation, entity/pool type-check and a Node import
without invoking deployment. The provider fixture was
`~/.cache/chad/cloud-compatibility/alchemy-beta.87-l6j3gX/`;
the exact generated fixture path is retained in
`~/chad-cloud-provider-20261218-3.log`.

Beta.87 supplies instance storage at runtime but omits it from the entity
constructor's admitted service type. The proof uses an explicit optional-service
check and rejects an unsupported runtime, with no type assertion or in-memory
fallback. Native dependency build scripts remain disabled; this is not a
workerd execution proof.

The additional released-process exit-status regression passes separately from
the 226-test suite. Against Chad's current vendored dependencies, the affected
skills, seeding, spawner and one-off redaction scenarios pass: eight tests across
four files.

The current checkout builds and type-checks, and lint passes. The repository's
full `check` command stops at pre-existing formatting issues in `DESIGN.md` and
two `.impeccable/questions/` JSON files. Those unrelated files were not changed.
All changed files pass targeted formatting checks.

## 18 December 2026: combined proof and regression fence

The final combined runner passed the build/type-check, all 226 existing tests,
the separate exit-status regression and the provider's strict install,
type-check and Node import in one invocation.

- Core fixture: `~/.cache/chad/cloud-compatibility/effect-4.2.0-0MtFHx/`.
- Provider fixture: `~/.cache/chad/cloud-compatibility/alchemy-beta.87-WJdFyo/`.
- Combined log: `~/chad-cloud-compatibility-20261218-final.log`.

The exit-status regression was independently checked against a deliberately
unredacted handle in an isolated fixture. It failed on the exposed synthetic
one-off value. Restoring only that temporary mutation makes it pass again.
The red/green logs are `~/chad-cloud-redaction-red-20261218.log` and
`~/chad-cloud-redaction-green-20261218.log`. No live data or credentials were used.

At that milestone, workerd restart, persisted-message deduplication, delayed
delivery, timer storage/mailbox recovery, cloud authentication and data
conversion were not verified. Image tests have not run. The source checkout's
vendored dependency catalog is unchanged.

## Cloud implementation in progress

The isolated `cloud/` package now uses the maintained
`@cloudflare/vitest-plugin@1.13.0` with Vitest 5.1.0. The initially inspected
`@cloudflare/vitest-pool-workers@0.23.0` is deprecated and uses an older
Miniflare runtime. This is a tooling correction, not a runtime compatibility
override.

The first generated Drizzle migration includes workspace and execution tables.
Real workerd tests pass six workspace scenarios and five authentication/input
scenarios. These cover competing revisioned writes, rollback, record
conversion, identity separation, revocation, secret redaction and bounded
streamed JSON requests. Evidence: `~/chad-cloud-tests.log` and
`~/chad-cloud-auth-tests.log`.

Subsequent targeted runs pass seven execution scenarios and three HTTP scenarios,
including the actual public Worker composition. The timer suite passes eleven
real workerd scenarios covering persisted delivery, delayed delivery, eviction and
hard restart at each scheduling checkpoint. Evidence:
`~/chad-cloud-http-execution-tests.log` and `~/chad-cloud-tests-2.log`.

Additional verified seams include scoped plugin/connector persistence, retained
archives, actual RSA Access JWT verification, cross-request public-key caching,
authenticated dashboard assets and cancellation cleanup for stalled input
streams. The latter uses a demand-driven stream fixture, not a timer.

The full gates are not yet green: schemas and native/import integration remain
under active development. Earlier whole-suite failures must be rerun against the
final generated migrations before claiming completion. Dashboard builds are now
an Alchemy `Build` resource consumed by Worker assets, not chained package
scripts.

The previously pending work, through `53aa106`, was pushed to `origin/main`.
No account changes, deployment, live database reads/imports or responder
handover were performed.

## Bun migration and integrated runtime verification

The active dependency graph now uses published Effect 4.2.1 and Clanka 0.30.0.
Bun 1.4.5 is the sole package manager, including the Nix environment, CI, image
build and plugin installation. Node remains the daemon and test runtime.
Root, UI and cloud retain independent frozen Bun lockfiles. Root and UI use
TypeScript 7.0.2 with the supported Effect compiler patch; cloud uses
TypeScript 6.0.3. Required and present optional physical peers pass the explicit
peer gate. The rejected newer provider graph and selected versions are recorded
in [the compatibility evidence](../proof/cloud/latest-compatibility.md).

Verified integration evidence:

- The separate-process native executor scenario uses real Miniflare D1 and a
  private Cluster pool service binding. It survives native SIGKILL and cloud
  restart, restores committed history and usage, reconciles lost checkpoint and
  completion responses, and does not rerun completed work.
- Six workspace scenarios pass alongside that cross-process scenario.
- Sixteen Cluster runtime scenarios pass, including timer restart checkpoints,
  machine-scoped scheduling and steering/stop/reset receipt replay.
- Fourteen execution and activity scenarios pass after adding canonical thread
  identity and original request payload to execution snapshots.
- Managed MCP responses preserve resource scope through delayed completion,
  failure and cancellation. The actual public Worker abort test passes.
- Public Worker authorization, input, Access, dashboard assets and unavailable
  private-pool boundaries pass. An unavailable pool does not enable direct-D1
  session coordination.
- Real connector admission tests cover concurrent duplicate ingress, source and
  attachment metadata, steering, completed-message replay, stop and reset.

These results do not yet establish complete native daemon composition or safe
operational import activation. Those integrations remain under development,
and the complete final root, cloud and image gates must be rerun after they
freeze. Earlier root evidence was 240 passing tests, UI evidence was 20 passing
tests plus typecheck and production build. Those counts are not a final gate
for subsequently added native composition files.

A subsequent integrated default-daemon run passes 247 tests across 107 files.
The complete cloud suite passes 78 tests across 24 files. New generic plugin
admission, background timer access, scoped native activity, import gating and
the synthesized production-pool proof were still being added after these runs.
The existing cross-process proof uses a fixture pool, not Alchemy's generated
production entrypoint, so it is not evidence for that entrypoint's wiring.

The container regression subsequently passes all eight scenarios. After wiring
the owner import routes and durable application gate into the public Worker,
eight public routing scenarios pass, including plugin admission without an
active execution, receipt replay across reset, cancellation and pool outage.

The state inventory audit found that the earlier importer rejected populated
sessions, history, turns and timers. It also found normal large image and plugin
records above its limits. This is an acceptance blocker, not a completed
migration. Operational execution and timer import adapters, consumed-event
receipts, large plugin values and bounded import transport are being integrated.
The final full-suite results must cover these additions before handover.

No deployment, live source export/import, credential changes or responder
handover has occurred.

## 19 December 2026: integrated application state and native execution

Operational import now covers execution history, original turn identities,
continuations, workspace records, plugin values, connector state, notices and
shared cron definitions. Prepared HTTP import combines 10 MiB history with a
1 MiB plugin value and ordinary application records, using bounded pages and
standard coverage receipts. Missing coverage prevents activation.

The actual Alchemy-generated production pool passes the original three runtime
scenarios: native import and Gate release, 10 MiB crash/recovery, and two-machine
timer isolation. These use persisted local D1 and real Native/Clanka composition
where specified, with official ChatTest only at the external chat boundary.
See [the exact acceptance boundaries](../cloud/test/fixtures/e2e-native-evidence.md).

Recent full local gates pass:

- Root: 264 tests across 113 files, build and TypeScript check.
- Cloud workerd: 125 tests across 38 files.
- Dashboard: 20 tests, TypeScript check and production build.
- Container: eight scenarios.
- Installed physical peer checks for all three package boundaries.
- Root and cloud lint, plus repository-wide formatting.

Logs are retained under `~/.cache/chad-final-*`, with dashboard evidence in
`~/.cache/chad-ui-gate-resumed.log`.

The full-cloud run exposed an unsafe dependency-composition collision: an import
adapter constructed the same PluginTurns layer with local Sessions while public
routes required private-pool Sessions. Public import targets now accept explicitly
provided services and share the public authority. The pool-outage regression
verifies a real binding call, HTTP 503 and no admitted work.

Idle background-task changes now persist independently of foreground checkpoints.
Task revision and producer incarnation prevent delayed checkpoints from restoring
completed tasks. The assigned current machine alone can update this metadata.

New reset pagination requires append-only migration
`0007_petite_meteorite.sql`. Command tests now use generated migrations rather than
creating missing tables themselves.

All four generated-production-pool scenarios now pass together in 76.98 seconds:
`~/.cache/chad-production-four-final-20261219.log`. The added shared-Cron scenario
uses gateway A and executor B, chooses the trusted imported C2 connection over a
C1 hint without forking, and verifies actual D1 task metadata. Active and idle
resets close real background processes, run hooks once without an extra model
turn, and preserve `after-end -> reset -> successor beforeTurn` ordering.

The initial ordering failure was a fixture assumption, not a native runtime bug:
plugin `afterTurn` queues work asynchronously, so foreground success may arrive
before the hook finishes. The corrected fixture observes hook order separately
and supplies the same reset handler to turn preparation and polling, matching
the actual Daemon composition.

The owner approved the final push including the repository's existing automatic
image-publication workflow. That approval does not authorize Cloudflare deployment,
live source reads/imports, credential changes or responder handover.
