# Chad cloud backend

Status: owner-approved design; development authorized, not deployed.
Date: 18 December 2026.
Inspected source baseline: `1fb5356ab2acfa49b494b414281506572158db57`.
Implementation evidence: [progress log](./cloud-backend-progress.md).

Toolchain revision: the owner subsequently authorized Bun as the only package
manager across the repository and released, current Effect dependencies instead
of retaining the daemon's vendored snapshot. Earlier compatibility findings
below record the investigation, not a requirement to retain obsolete pins.
Infrastructure builds belong in Alchemy's resource graph.

## 1. Outcome and scope

Move all durable state currently held in Chad's local SQLite database to a
Cloudflare-backed backend. Keep Chad's native agent execution, local tools and
self-editing workspace on registered machines. Use Alchemy V2 and its Effect
Cluster Cloudflare integration rather than replacing Cluster with a custom
scheduler or queue framework.

The outcome is one shared workspace that remains readable and editable while
the desktop is offline. Work assigned to an offline machine waits for it.
Multiple machines can register, but there is no automatic execution failover.

The owner approved the design and requested implementation on 18 December 2026.
Development begins with the isolated compatibility/platform slice. Database
import, account changes, deployment and live responder handover remain subject
to separate explicit approval.

### Owner-confirmed direction

- All local database data belongs in the cloud, not just tasks and notes.
- Use Cloudflare, Alchemy and Effect Cluster.
- Register multiple machines from the beginning.
- Keep work on its assigned machine when that machine is unavailable.
- Pin sessions to machines; reassignment is explicit.
- Preserve existing scheduling behavior rather than introducing minute-level
  timing as an implementation shortcut.

### Proposed implementation decisions

- D1 stores shared relational application records.
- Durable Objects host Cluster entities and their mailboxes.
- Timer-local scheduling state lives with its owning entity.
- Session entities coordinate admission; D1 guards durable attempt ownership.
- Local executors connect outbound over authenticated HTTPS.
- Begin with bounded polling for assigned work and steering. Persistent
  connections are an optimization, not a correctness dependency.
- Keep the existing Discord gateway on one designated machine initially.
- Preserve the Node/Nix runtime toolchain, with Bun as the sole package manager. Selecting Alchemy
  does not implicitly authorize a package-manager migration.

### Non-goals

Offline-first database synchronization, automatic machine selection or failover,
multi-user collaboration, cloud shell execution, filesystem synchronization,
moving model credentials into the cloud, changing the default model, adding
OpenCode delegation, rewriting all plugins, or replacing Chad's native agent.
No R2, Queues, Cloudflare Workflows or separate workflow ledger without a
demonstrated requirement.

## 2. Evidence and compatibility

The application uses `SingleRunner.layer` and one SQLite connection.
Its Effect dependencies are vendored from commit
`637648e53b911682867acd62033fa90473c6f262`, described by
[`vendor/manifest.json`](../vendor/manifest.json); the installed package reports
4.1.4. The UI's Effect version is not the daemon's compatibility baseline.

The initially inspected published `@alchemy.run/effect-cluster` version was
`2.0.0-beta.88`, requiring Effect `~4.2.0`. The implementation proof rejected its
published dependency graph: pinned Distilled rc.23 packages require Effect
`~4.1.7`. Do not bypass that conflict with peer overrides.

The selected proof candidate is matching Alchemy/provider `2.0.0-beta.87` with
Effect 4.2.0 and matching SQL drivers. Its declared peer ranges are compatible
and its strict-peer install, entity type-check and Node import have passed.
Chad's isolated build and existing non-image suite also pass on Effect 4.2.0.
These results do not prove cloud runtime behavior.

The provider proof uses an isolated TypeScript 6.0.3 toolchain because its
`capnp-es` dependency does not declare TypeScript 7 support. Chad's TypeScript 7
compiler and vendored installation remain unchanged. Preserve this dependency
boundary rather than downgrading the daemon or loading incompatible Effect
runtimes into one process.

Alchemy's Cloudflare implementation supports persisted entity messages,
`DeliverAt`, workflows, singletons and second-level cron wake-ups. Messages and
replies live in each object's SQLite. A cut-short handler can run again.
In-memory entity state does not survive passivation or restart.

Alchemy's external-program deployment path requires Node. Chad's whole daemon
cannot be deployed unchanged through that path onto Workers. Extract protocols
and cloud-safe handlers, not a Node daemon wrapped in a Worker.

### Existing guarantees to retain

- Accepted queued work has been persisted.
- Stable message and timer request keys deduplicate delivery.
- Follow-up owner messages can steer a running turn.
- Timer runs do not overlap, including explicitly queued runs for that timer.
- Downtime produces one catch-up run, not every missed cron occurrence.
- Recurring schedules advance after the current run ends.
- Cancellation or replacement prevents a stale, not-yet-admitted run.
- An already-admitted run is not cancelled merely by cancelling its timer.
- Restarted turns retain their turn ID, restored history and accumulated usage.
- Saving a todo or note never authorizes execution.
- Existing owner allowlists, secure credential flows and secret redaction remain.

The source evidence includes [`Turns.ts`](../src/Turns.ts),
[`Timers.ts`](../src/daemon/Timers.ts),
[`SessionEntity.ts`](../src/daemon/SessionEntity.ts),
[`resume.test.ts`](../test/process/resume.test.ts), and
[`cron.test.ts`](../test/process/cron.test.ts).

## 3. Target topology

```text
Dashboard / MCP clients                 Designated Discord connector
          |                                        |
          +----------- authenticated API ----------+
                              |
                    Cloudflare API Worker
                    Effect HTTP/RPC boundaries
                              |
                    Alchemy DurableObjectPool
                    - Session coordination
                    - Timer scheduling/run lanes
                    - Machine control
                              |
                     D1 application services
                              ^
                              |
                    outbound executor protocol
                              |
                    Registered Node machines
                    - Clanka/model execution
                    - local plugins and MCP clients
                    - shell, files and repositories
                    - model/tool credentials
                              |
                       private memory API
                              |
                    Existing Asphodel daemon
                    Separate memory database
                    Backend move deferred
```

The pool Worker is generated by Alchemy. The public API is a separate,
authenticated surface, connected through service bindings where supported.
Do not expose the pool's infrastructure gateway token to browser or MCP clients.

Machines are executors, not interchangeable Cluster runners. Cloud entity
relocation must never imply that another physical machine may run a session.

Domain values and RPC payloads use Effect Schema. Binding objects, database
handles, local file services, credentials and raw request objects do not cross
runtime boundaries. Authentication, version and trace context cross explicitly.

## 4. Data ownership and complete coverage

All entries below are cloud-held in the target. Local files remain local unless
their explicit role is a cloud export or a disposable cache.

- `sessions`: D1 session records, assignment and saved environment/history metadata.
- `session_messages`: D1 ordered conversation records.
- `turns`: D1 logical turns, usage and outcomes, with separate attempts.
- `steers`: D1 steering admission and delivery state.
- `prompts`: D1 prompt-admission identity.
- `commands`: D1 chat-command deduplication, not a shell-command execution journal.
- `session_updates`: D1 ordered updates to the agent's saved context.
- `notices`: D1 durable notice intent and delivery observations.
- `timers`: timer entity state, including revision and current occurrence.
- Cluster messages and replies: Cluster-managed Durable Object SQLite mailboxes.
- Cluster runner locks/registration, where present: replaced by Cloudflare
  routing, with historical metadata retained in a cloud-held import archive.
- `core_discord_shards`: cloud store scoped to connection and connector.
- `plugin_kv_<name>`: cloud namespace with explicit workspace or machine scope.
- `chad_meta` and migration bookkeeping: retained cloud-held source metadata;
  the target has its own schema/deployment metadata.
- New machine identities and attempt records: D1 application records.

This is a source-level inventory, not a claim to have queried the live database.
Before any import, enumerate `sqlite_schema`, all plugin tables, keys and schema
versions through an authorized read-only export. An unknown table or namespace
blocks a claim of complete coverage until it has an owner or an explicit
retained-history disposition.

### Plugin data

Todos, notes and catalog are workspace-scoped. Preserve record IDs, revisions,
sources, archived records and legacy project labels. The existing snapshots
become relational records through a validated conversion, not an unreviewed
rewrite of content.

Cron definitions are workspace-scoped, with a target machine. Plugin activation
and readiness are machine-specific. A due run waits when its target's required
plugin is unavailable.

Asphodel spools, Sentry admission state and custom plugin stores require
namespace-by-namespace classification. Preserve bytes and provenance until the
classification and decoder are verified. Machine scope changes visibility, not
storage location: the data still lives in the cloud.

A remote `get` followed by a remote `set` is not an atomic plugin mutation.
Move built-in read-modify-write behavior into server operations. Custom stores
need revisioned compare-and-set or a serialized mutation owner before concurrent
writers are enabled. Existing in-process semaphores are insufficient.

Historical framework records that have no active target equivalent belong in a
bounded, versioned D1 import archive, indexed by source store and source key.
They remain cloud-accessible evidence, not executable mailboxes or live locks.
This avoids silently excluding internal database records from the move.

### Local state intentionally outside this database move

`repo/work`, applied Git trees, skills, persona, plugin source, working
directories, caches, sockets, model logins and tool secrets stay on machines.
`state/model` and other file-based settings do not silently become shared.
Persisting an execution record centrally does not move its files or credentials.

The optional external Asphodel service has a separate database. Its daemon owns
long-term memory extraction and recall; Chad's plugin owns pending ingestion and
cached state in Chad's database. The plugin-side state moves in this phase.

Keep the existing Asphodel daemon and memory bank for this phase, reachable
privately by authorized executors. Porting its backend to Cloudflare is deferred.
If its host is unavailable, memory recall is unavailable and ingestion queues
under the existing bounded retention rules. This phase does not remove that
host dependency or make the separate Asphodel database part of Chad's import.

## 5. Durable contracts

These TypeScript shapes describe proposed service contracts, not copy-ready SDK
signatures. Implementation uses Schema-backed refined IDs and tagged errors.

```typescript
type MachineIdentity = {
  readonly machineId: MachineId
  readonly incarnationId: IncarnationId
}

type ExecutionRef = {
  readonly sessionId: SessionId
  readonly requestKey: RequestKey
  readonly turnId: TurnId
  readonly attemptId: AttemptId
  readonly machine: MachineIdentity
}

type AttemptState =
  | { readonly _tag: "Running"; readonly lastEventSequence: number }
  | { readonly _tag: "Interrupted"; readonly reason: InterruptionReason }
  | { readonly _tag: "Finished"; readonly outcome: TurnOutcome }

type Presence =
  | { readonly _tag: "Connected"; readonly lastSeenAt: number }
  | { readonly _tag: "ContactLost"; readonly lastSeenAt: number }

type PluginScope =
  | { readonly _tag: "Workspace"; readonly workspaceId: WorkspaceId }
  | { readonly _tag: "Machine"; readonly machineId: MachineId }
```

Presence is separate from attempt state. A heartbeat timeout does not conclude
that a process died, release its execution ownership or authorize a retry.

### Service operations

- Machine control: register, revoke, connect, heartbeat and list; return machine
  identity and protocol compatibility.
- Session admission: submit message/plugin request, steer, reset, request stop
  and explicitly reassign.
- Execution: list assigned work, claim, append ordered events, complete and
  reconcile.
- Timer control: schedule, replace, cancel and list; persist desired revision
  and occurrence.
- Workspace: existing task, note and catalog operations with revision semantics.
- Plugin persistence: scoped reads and guarded mutations with bounded pagination.
- Connection persistence: read/update resume state under the connection owner.
- Export: bounded consistent export of application state and pending intent.

Expected failures include invalid input, unauthenticated, forbidden,
incompatible protocol, not found, revision conflict, wrong machine,
stale incarnation, attempt conflict, unresolved attempt, unavailable capability,
storage unavailable and corrupt persisted data. Existing REST failures retain
their established status meaning. New machine failures use explicit tagged DTOs.

### Assignment and claims

New sessions use the workspace's configured default machine unless explicitly
targeted elsewhere. The default is a setting, not inferred from presence.
Session reassignment is revision-guarded and refused while an attempt is active
or its result is unresolved.

Claims use D1 atomic guarded writes and uniqueness constraints, not the lifetime
of a DO handler or a client connection. Only the assigned, non-revoked machine
with its current authorized incarnation may claim.

The session entity validates and orders requests; D1 is the authority for
attempt ownership. Cluster mailbox replay re-enters that guard. There is no
second local work queue with independent permission to execute.

Claim results are idempotent by claim operation identity. Repeating the same
claim returns the same attempt. A conflicting claimant receives a typed refusal.

### Persistence constraints

- Request identity is unique within the workspace and source namespace.
- A session has at most one active or unresolved execution attempt.
- An attempt belongs to one request, machine and incarnation; those references
  cannot change after admission.
- Checkpoint identity is unique by attempt and event sequence.
- Completion is a legal guarded transition, not an unrestricted row replacement.
- Membership, tag and relationship identities have explicit uniqueness guards.
- Plugin namespace identity includes scope, owner and plugin name.
- Imported archive records are unique by import ID, source store and source key.

Use Drizzle-managed schemas and migrations for application-owned SQL, with
snake_case database names and camelCase TypeScript fields. Framework mailbox
tables remain owned by Cluster, not application migrations.

The machine transport's versioned DTOs include:

```typescript
type ClaimInput = {
  readonly requestKey: RequestKey
  readonly incarnationId: IncarnationId
  readonly operationId: OperationId
}

type ClaimResult =
  | { readonly _tag: "Granted"; readonly execution: ExecutionRef }
  | { readonly _tag: "AlreadyFinished"; readonly outcome: TurnOutcome }

type CheckpointInput = {
  readonly execution: ExecutionRef
  readonly operationId: OperationId
  readonly firstSequence: number
  readonly events: ReadonlyArray<ExecutionEvent>
}

type CheckpointResult = {
  readonly committedThrough: number
}
```

Authentication establishes the machine principal independently of payload IDs.
Bound batch size and decode event variants before service logic. Protocol
versions and operation IDs are required envelope fields; incompatible clients
fail before claiming work. Transport failures are not execution outcomes.

### Event and completion writes

Each event batch carries the execution reference, operation identity and
contiguous sequence range. D1 commits events and the attempt checkpoint together.
A duplicate with identical contents succeeds without reapplying; conflicting
contents or sequence gaps are rejected.

Completion verifies the active attempt, incorporates its final checkpoint and
records the outcome atomically. A duplicate identical completion returns the
stored outcome; a contradictory completion is a conflict.

Raw shell output is not required to become a new persistent log stream. Persist
the history, metadata and updates Chad currently persists, plus the minimum
attempt progress needed for reconciliation. Existing redaction applies before
serialization and persistence.

## 6. End-to-end behavior

### Message acceptance and execution

1. The connector or API authenticates the caller and checks owner permission.
2. Parse the message through Schema; preserve its existing source dedupe key.
3. Deliver a persisted admission RPC to the session entity.
4. The handler records the logical request and session data idempotently in D1.
5. Acknowledge acceptance only after that application record commits.
6. The assigned executor polls a bounded assigned-work page.
7. It claims one request and receives a cloud-committed attempt identity.
8. The local Clanka runtime executes using cloud-held history and local tools.
9. Ordered updates and final outcome commit through the execution API.
10. Chat delivery uses recorded intent and observations; uncertain provider sends
    are reconciled where possible, never described as exactly-once by assumption.

Mailbox persistence and a D1 write are separate transactions. A crash between
them is recovered by replay and the request's unique key. D1's pending-request
index makes committed work discoverable even if an optional notification fails.
No transaction remains open while a machine or provider runs.

### Reconnect, restart and cloud outage

- A reconnecting process presents the same incarnation and reconciles its active
  attempt before claiming other work.
- A restarted executor has a new incarnation. The local machine lock must prove
  the predecessor is no longer running before normal restart reconciliation
  authorizes a replacement attempt.
- If predecessor death cannot be established, keep the attempt unresolved and
  require explicit reconciliation. A new process ID alone is not proof.
- A confirmed restart can resume the logical turn with its original turn ID,
  saved history, restart note and accumulated usage.
- In-flight external actions can remain uncertain. Turn resumption must not be
  advertised as safe replay of every prior tool action.
- During cloud loss, start no new claimed work and pause before subsequent tool
  actions/checkpoints that require cloud authority. An already-issued external
  action may finish. Buffer only bounded, redacted pending updates locally; if
  they are lost in a crash, expose the uncertainty rather than inventing success.
- A local recovery file may retain an opaque attempt identity, but is not a
  second authoritative application database or execution scheduler.

### Steering, stop and reset

Steering messages retain their source identity, are admitted once and target the
session's active attempt. Their delivery and acknowledgement survive a cloud
restart. Stale attempts cannot consume steering for a replacement attempt.

Stop has two facts: requested and confirmed stopped. A disconnected machine
cannot truthfully confirm a stop. Cancelling a pending request prevents its
claim. A stop for an active attempt stays scoped to that attempt.

Reset ends the old session and creates its successor transactionally in D1.
Preserve Chad's distinction between a thread's identity and its successive
sessions. Old pending inputs are handled under the existing dropped/steered
rules, not silently attached to the new session.

### Timers

The timer owner persists schedule revision, desired next time, cancellation
state, admitted occurrence and any pending dispatch/completion intent.
An occurrence uses a stable timer/revision/scheduled-time identity; retain the
legacy request key for imported already-admitted runs.

Scheduling success requires recoverable wake-up intent, not just a row that no
alarm will revisit. Prove the supported instance-storage/delayed-message
composition in workerd. Do not assume Alchemy's public instance-storage
transaction also commits Cluster mailbox changes.

If that transaction cannot cover wake-up creation, use a durable timer-local
dispatch journal plus a proven recovery wake-up, and test a kill between every
write and arm step. Failure to demonstrate recovery blocks timer delivery.
Do not fall back to minute-level Cron Triggers as an unnoticed behavior change.

Keep the timer's ordered run lane with the same ownership boundary. The existing
`Timer` and `TimerRuns` protocols can remain logical interfaces, but their
current shared SQL transactions and process-local Deferred map are not portable.

Admission is the linearization point: cancellation/replacement ordered before
admission prevents the occurrence; cancellation after admission does not stop
that run. Retain admitted dispatch intent until the session acknowledges it.
Cross-entity retransmission uses the same request key.

The timer waits for its run's durable completion, not an in-memory Deferred.
It then advances a recurring schedule to the next time after completion.
An offline machine holds one overdue occurrence; missed times do not accumulate.
Do not replace this behavior with a generic recurring `Cluster.Cron`.

### Plugins and Discord

Machine plugin activation advertises readiness. Cloud admission does not assume
that a plugin with the same name is active everywhere. Scheduling does not grant
permission to load or publish plugin code.

One explicitly designated connector owns each Discord gateway connection.
Multiple registered executors must not each start the same bot responder.
Store gateway resume state centrally, but keep its token local initially.
If that connector is offline, Discord intake is unavailable; cloud REST/MCP,
workspace editing and existing accepted work remain available.

### Retention and export

Preserve existing retention behavior, including retained turn history.
Separate local-directory cleanup from cloud history pruning. A cleanup request
for an offline machine remains pending and does not imply its files were removed.

The existing local-volume backup command is not a complete cloud backup.
Provide an application export with schema versions, stable IDs, revisions,
pending intents, timer state and execution references. Quiesce execution for a
consistent recovery export, or implement and prove a versioned export boundary.
Do not promise one transaction over D1 and all Durable Objects.
Restore through supported application contracts, not raw modification of
Cluster-managed mailbox tables.

## 7. Security, observability and limits

Browser owner sessions, MCP clients and machine credentials are distinct
principals. Registration requires owner authorization and issues a revocable
credential through a secure flow. Store credential verifiers, not plaintext
machine tokens, in application records.

Use the existing private dashboard identity boundary where compatible. The
exact cloud identity provider/domain configuration is deployment preparation,
not permission to make the API public or weaken MCP authentication. Browser
identity must not automatically authenticate to `/mcp`.

Revocation blocks new claims, reads and mutations. It does not prove local
processes stopped. Outstanding attempts stay visible for reconciliation.
Protect cookie-authenticated mutations against CSRF and restrict origins.
Apply bounded request bodies, event batches and pagination. Registration and
capability metadata never grant additional repository or publication permission.

Trace API admission, entity handling, claim, checkpoint and completion, with
explicit context propagation across runtime hops. Preserve secret redaction.
Do not record credentials, full prompts, private file contents or arbitrary
error dumps in diagnostic telemetry.

The minimum operational view shows connected machines, pending work and oldest
pending age, unresolved attempts, due timers and storage failures. Metric labels
use bounded outcomes, not session/machine/request IDs. Retain the existing
telemetry destination; selecting a new exporter is separate configuration.

Lists are bounded and keyset-paginated. Index requests by assignment/state/order,
events by attempt/sequence, and activity by timestamp/stable tie-breaker.
Current SQLite `rowid` cursors need an explicit stable sequence when the target
schema changes. Query plans and per-page round trips are verified on realistic
fixtures; no query per returned task or session.

## 8. Infrastructure and code ownership

Alchemy V2 owns the API Worker, pool, namespaces, D1, service bindings and stage
outputs. Use matched pinned versions after the compatibility gate. Alchemy state
is durable, stage-isolated infrastructure metadata, separate from Chad data.

Review a plan before deployment: account/profile, stage, resource names,
bindings, custom domains, database changes, replacements and deletions.
No automatic adoption, resource replacement or stage destruction.
No second hand-maintained infrastructure graph in Wrangler.

Proposed additive file map, subject to names settled during implementation:

- `alchemy.run.ts`: stack and deployment outputs.
- `src/cloud/Cluster.ts`: pool declaration and cloud composition.
- `src/cloud/Api.ts`: authenticated HTTP, MCP and machine entrypoints.
- `src/cloud/protocol/`: Schema codecs for machine/runtime hops.
- `src/cloud/entities/Session.ts`: cloud admission and routing.
- `src/cloud/entities/Timer.ts`: durable scheduling and ordered run state.
- `src/cloud/services/`: application services and auth policy.
- `src/cloud/storage/`: Drizzle schemas, migrations and D1 adapters.
- `src/executor/`: machine client, claims, checkpoints and reconciliation.
- `test/cloud/`: workerd binding, mailbox and persistence scenarios.
- `test/process/`: real local-process reconnect/restart scenarios.

Extract shared protocols from `SessionEntity.ts` and `Timers.ts` without importing
the Node handlers into the cloud bundle. Keep the local execution portions of
`SessionEntity.ts`, `Spawner.ts`, `Loader.ts`, `Apply.ts`, model login and MCP
process handling on Node.

Adapt `Sessions.ts`, `Activity.ts`, `Notices.ts`, `PluginTurns.ts`, `Plugins.ts`,
`Handler.ts`, Discord storage, `Prune.ts` and backup/restore through their real
service seams. Preserve existing REST/MCP DTOs unless an explicitly reviewed
version change is necessary. Do not expose a generic remote SQL endpoint.

This uses executable composition and inward shared contracts, informed by the
owner's Effect monorepo reference, without requiring a repository-wide workspace
restructure or package-manager change.

## 9. Delivery slices and verification

Every slice pairs behavior with its test, implementation and refactor. Do not
write a second test framework or rely on module mocks.

### A. Dependency and platform proof

On isolated development data, select compatible Effect, Clanka, chat and Alchemy
versions. Run existing build/type/lint/tests. Prove one persisted cloud entity
survives restart and a duplicate primary key does not repeat admission.
Prove delayed delivery and instance-state restoration in workerd.

Exit gate: a supported dependency graph and real Cloudflare-runtime evidence.
Do not upgrade the live desktop as part of this proof.

### B. Cloud workspace and plugin persistence

Implement the existing task/note/catalog operations over D1 with the same IDs,
sources, revisions and failures. Exercise the real HTTP/MCP operations, competing
edits and an uncertain response followed by a read. Verify snapshot conversion,
all records across pages, and atomic built-in plugin mutations.

Exit gate: a browser and MCP client see the same development data while no local
executor runs. This is a vertical milestone, not the final scope.

### C. Machines, sessions and execution

Register two fixture machines and pin different sessions. Verify authentication,
wrong-machine rejection, duplicate claims, ordered events, result deduplication,
steering and stop/reset behavior.

Kill the cloud handler after an attempt commits but before its response returns.
Drop the executor connection while a fixture external action runs. Verify no
competing attempt starts. Kill and restart the executor separately; verify the
same logical turn resumes only after predecessor reconciliation.

Exit gate: execution ownership is enforced through real storage/process seams,
not merely asserted in an in-memory entity.

### D. Timers, connectors and remaining database consumers

Port existing timer/cron scenarios, including cancellation/replacement races,
offline catch-up, plugin inactive holds, no overlap, failed reply persistence
and process restart. Test the timer write/arm crash gap and dispatch/completion
gaps explicitly. Keep second-level tests.

Verify one Discord connector owner, cloud gateway state and no duplicate
responder. Cover notices, activity, scoped custom plugin stores, cleanup and
export/restore. Verify protocol-version refusal during mixed-version reconnect.

Exit gate: every inventoried local table/namespace has verified target behavior.

### E. Separately approved live data handover

Only after explicit production/data approval: export and validate the existing
database, retain a protected source backup, drain/pause execution, import through
validated mappings and reconcile counts, IDs, revisions and pending work.
Historical execution evidence must not become a new executable request.

Runner locks are not imported as live ownership. Preserve framework history in
the source export and translate only genuine pending application intent.
Verify restart, registered-machine access and signed-in dashboard/MCP behavior
before declaring the cloud authoritative. A rollback after cloud writes requires
an explicit reconciliation plan; switching back to a stale SQLite file is unsafe.

Exit gate: no live feature still relies on a local authoritative SQLite store,
and a development restore has recovered both content and pending intent.

## 10. Review status and acceptance

The owner approved this design after reviewing it in Plannotator and discussing
the Asphodel boundary. The Plannotator response itself was annotated; the later
explicit chat approval is the approval evidence. This is not evidence that any
cloud capability has been built, tested or deployed.

Implementation acceptance requires:

1. All inventoried durable local database state has a verified cloud owner.
2. Content/history remain available with all executors offline.
3. Multiple machines register without duplicating responders or work.
4. Sessions remain pinned and offline work waits.
5. Timing, steering, restart, cancellation and revision semantics remain covered.
6. No transaction or lease is claimed to guarantee exactly-once external effects.
7. Backup/restore covers D1, timer state and recoverable pending work.
8. Existing permission and credential boundaries remain intact.

Engineering gates still open: compatible dependency selection, timer-local
storage/mailbox recovery proof, full live-store inventory, custom-plugin scope
classification and cloud identity configuration. These are implementation
discovery/checks, not requests for the owner to redesign the system.

### Sources

- [Alchemy Cluster concepts](https://alchemy.run/cluster/what-is-effect-cluster/)
- [Alchemy Cloudflare pool](https://alchemy.run/cluster/cloudflare)
- [Alchemy existing-program boundary](https://alchemy.run/cluster/existing-programs)
- [Selected provider metadata](https://registry.npmjs.org/@alchemy.run%2feffect-cluster/2.0.0-beta.87)
- [Rejected candidate metadata](https://registry.npmjs.org/@alchemy.run%2feffect-cluster/2.0.0-beta.88)
- [Provider pool source](https://unpkg.com/@alchemy.run/effect-cluster@2.0.0-beta.88/src/Cloudflare/DurableObjectPool.ts)
- [Instance storage contract](https://unpkg.com/@alchemy.run/effect-cluster@2.0.0-beta.88/src/Host.ts)
- [Effect team's Cloudflare talk](https://www.cloudflare.com/connect/2026/session/durable-ai-workflows-with-effect-maintaining-open-source-at-scale/)
- [Ratstack: Alchemy](https://ratstack.sh/skills/learn-alchemy)
- [Ratstack: durability](https://ratstack.sh/skills/durability)
- [Existing desktop scope](./desktop-fork-scope.md)
- [Existing development constraints](./desktop-development.md)

This proposal supersedes the desktop-only database target in the existing fork
scope if approved. It does not rewrite that historical approval or loosen its
live-service, credential or publication boundaries.
