# chad mobile

A single-user reminders, notes and voice recording app. Reminders and notes sync
both ways with the shared Chad workspace on Cloudflare, the same tasks and notes
the web board, MCP and agents see. Original audio has a separate opt-in private
backup path, described below.

Sync uses two Yielded Sync sources served by the cloud Worker, `/api/sync/tasks`
and `/api/sync/notes` (see `cloud/src/sync/`). `src/sync.ts` polls them and keeps
an offline journal under Application Support/sync, so edits made offline are sent
on the next successful poll. `src/replica.ts` turns `store.json` changes, including
lock-screen and Siri edits made by Swift, into commands, and writes synced lists
back into `store.json`. An edit to a copy that another device changed first is
rejected and the phone keeps the server's version. `src/contract.ts` mirrors
`cloud/src/sync/Contract.ts`; change both together.

Set `CHAD_WORKSPACE_URL` to the direct cloud origin when building. In Settings →
Sync, tap Connect to Cloud, sign in as the owner in the browser, compare the
approval code with the app and approve this phone. No computer or phone-specific
Cloudflare Access service token is needed. The normal revocable Workspace client
credential stays in Keychain; Swift adds it to requests and TypeScript sees only
its client ID. The credential cannot execute or administer workers. It expires
after a year unless revoked earlier through the owner's client-credential API.

The phone saves its pending credential before opening the browser. A retry first
checks that same credential, including after app termination between approval
and local confirmation. Browser URLs contain only its public verifier and ID;
callbacks contain only the ID. A callback alone never starts sync. The app must
prove the credential works against the cloud before saving the connection.
Approval links have a client-proposed deadline of at most ten minutes; expiry
does not revoke a credential already approved. Replaying approval cannot change
an existing credential, extend it, undo a rotation or restore revoked access.

This source does not change live Cloudflare Access policies. Browser routes need
owner Access sign-in; client API routes need to reach Chad's own credential
checks without requiring an Access service token. A service-token-only edge
policy still blocks this flow. Review and approve that infrastructure change
before live use. Disconnect stops sync without deleting phone records or cloud
records; owner revocation separately invalidates a lost phone's credential.

Older QR sign-in links (`chad://workspace-sync#…`) remain readable. Debug builds
also read `CHAD_WORKSPACE_URL`, `CHAD_WORKSPACE_CLIENT_ID` and
`CHAD_WORKSPACE_TOKEN` from the launch environment to seed a simulator
connection, or `CHAD_WORKSPACE_SIGN_IN_URL` to test browser approval locally.

On first sync, phone and cloud records reconcile. Device-only records upload;
an existing cloud record with the same ID wins
without overwriting it from an unversioned phone copy. A versioned record missing
from the cloud is not recreated. Before a cloud view replaces phone contents,
sync saves the previous phone store in `sync/recovery-local.json`. If that copy
cannot be saved or existing recovery data is unreadable, replacement stops.

The journal retains commands removed without a confirmed acceptance in the same
atomic write that removes them from the pending queue. A refused capture, such as
one past the cloud's 500-item cap, stays on the phone and is held across restarts
rather than sent repeatedly. Notes over 16,000 characters stay on the phone and
do not sync.

Settings → Sync → Export Recovery Copies exposes a read-only export of the
current store, sync journals, cached snapshots and displaced phone copies. It
never includes Keychain credentials, replays commands or clears recovery data.
Save it somewhere private and compare it with the cloud before manually copying
an edit back. These conservative copies can include changes already synced;
they are not a list of conflicts. Copies are deduplicated but not pruned, so
storage use grows with changed stores. They are local recovery, not an off-device
backup, and cannot protect against losing the phone.

- `src/` is state, rules and what each screen shows, in TypeScript with Effect SwiftUI.
- `ios/` is what only Swift can do: the screens (modelled on Reminders and Notes), the storage file and the nagging notifications.

Voice capture uses on-device English transcription through Hex and Parakeet.
After one-time setup, hold the microphone to speak and release to create a
reminder on Reminders screens or a note on Notes screens. Normal capture has no
transcript review or Save step. Slide up while holding to lock recording for
handsfree dictation, then use Stop. Locked recording can continue with the screen
off until stopped, interrupted by iOS, or limited by available device storage.

Notes also has Record Audio for standalone voice memos. Memos start without a
speech model and do not require transcription. They use compressed M4A audio and
have no artificial duration cap.

Voice Settings owns model download, microphone permission and bundled notices.
The model downloads only after an explicit setup action. Capture never downloads
a model or silently switches to Apple Speech or cloud transcription.

One pending voice draft and its recording survive interruption or restart.
Originals are verified into a separate local recording library before source
cleanup. Saving or discarding a transcription never deletes the archived original.
Recordings are excluded from system backup. Removing a recording from this phone
requires explicit confirmation; existing cloud backups are kept.
If cleanup fails after a save, the durable receipt permits cleanup to be retried.
Interrupted or failed input remains recoverable; older manual-review drafts do
not become automatic submissions after an update.
Pending captures replay by stable ID without overwriting an existing reminder or
note. Dictation from a note editor appends only if the note still matches the
captured text; a changed or deleted note keeps a read-only transcript that can be
copied or explicitly discarded. A single canonical voice receipt prevents replay
from recreating deleted captures or appending twice. If the saved
store changes before a queued write, the write is rejected rather than replacing
the newer state. Voice-only failures can be explicitly reloaded and replayed.
If an unrelated save also failed, automatic reload remains blocked to protect
that unsaved work.

If a reminder transcript has no title after date interpretation, it is retained
as a conflict so the transcript can be copied or the draft discarded.

## Private audio backup

Recording Backup connects this phone through an explicit authenticated browser
approval. A recording-only credential is kept in the device Keychain, never an
owner or agent-execution credential. Originals upload to a private Cloudflare R2
bucket with recording metadata in a separate D1 database. Audio is not sent to a
transcription provider.

The phone keeps its original after upload and marks a recording backed up only
after verifying a checksum and size receipt. Uploads run while Chad is open and
retry on return or explicitly. Offline, rejected and over-limit files stay local.
The current single-upload limit is 64 MiB. This is audio backup, not phone text
sync, automatic system backup, or an OTA app update mechanism.

Audio access is deliberately separate from existing workspace MCP permissions.
Recording, locking and stopping require explicit native user actions; no existing
MCP grant gains access to recordings. The recording-only REST API supplies private
metadata, original-file reads and uploads for authorized recording clients.
Phone credentials cannot delete cloud originals; cloud deletion is a separate
owner-only operation. A native restore interface is not yet implemented.

On a Mac with Xcode, Bun and XcodeGen:

```sh
bun scripts/run.ts
bun scripts/import-reminders.ts ~/reminders.json
bun scripts/device.ts
bun scripts/import-reminders.ts ~/reminders.json <device-id>
```

`device.ts` installs on a real phone and needs `CHAD_MOBILE_DEVICE` and `CHAD_MOBILE_TEAM` in the untracked `.env.local`. Import before the first launch; it refuses to overwrite a phone that has data.

The app copies its data to Files > On My iPhone > chad > Backups before each day's first change and keeps 14 days.

Capture without opening the app first: "New Reminder" and "Remind Me" are available to Siri, Spotlight, Shortcuts and the Action button.

Text captures keep stable IDs in a local inbox until the reminder is written and
verified on disk. Restarting between save and acknowledgement replays the same ID
without creating a second reminder. A failed inbox write fails the capture
instead of reporting success. Sync picks the reminder up from `store.json` once
it is written there.

Run `bun run check` for the TypeScript state tests and `bun run test:ios` on a Mac
for capture-inbox persistence, acknowledgement failure and legacy migration tests.
`bun run test:ios:local-store` runs only the local store core tests, and
`bun run test:ios:nag-planner` runs only the notification planner tests.

## Local store core, not wired yet

The Foundation-only core is split across `ios/LocalTypes.swift` (JSON and value
types), `ios/LocalEnvelope.swift` (codec and validation),
`ios/LocalEnvelopeFile.swift` (atomic replacement) and `ios/LocalStore.swift`
(transaction authority). It is groundwork for the next slice. The app does not
use it yet: `App.swift`, `StoreBridge`, `src/app.ts`, `Notes.swift` and
`Capture.swift` still read and write `store.json` through the existing paths. Do
not wire only some of those writers. The eventual cutover must move every writer
in one change so there is one local authority. Cloud sync does not use this core
either: it reads and writes `store.json` and tracks each item's server revision
there.

The core owns one envelope file containing the canonical store, per-record
versions, committed mutation receipts, sync acknowledgements and unresolved
conflicts. Opening with an existing envelope never reads `store.json`, including
when the envelope is corrupt. On first open it reads the legacy store, validates
the known item and note fields while retaining unknown fields, preserves record
IDs, fields and values, and atomically writes the envelope. The legacy file is
not written or removed.

`LocalStore.commit(storeId:operationId:timestamp:changes:)` first requires the
store generation to match. Each change carries an expected record version and
`before` value. Both must match the current record, so a value that changed away
and back still conflicts. Matching multi-record changes commit all records and
advance their versions and the store revision together. An overlapping change
writes a durable conflict with the proposal, current records and their versions,
leaves canonical data unchanged and does not advance revision. Unrelated record
changes can both commit. Reusing an operation ID with the same changes returns
the original receipt or conflict; a different payload is rejected. Commit
normalizes JSON numbers before comparison and persistence so a disk round-trip
does not change operation identity: integral doubles and integers fitting
`Int64` become signed integers, while 64-bit integers are never converted through
`Double`.

`LocalStore.acknowledge(storeId:operationId:remoteReceipt:timestamp:)` updates only
the named committed operation and only for the matching store ID. The remote
receipt is an opaque string supplied by the future transport, not a cloud schema
and not a secret. `LocalStore.state()` and `LocalStore.conflicts()` expose durable
state, including record versions, after a restart. There is no remote transport.

`LocalStore` uses an in-process lock on one instance. There is no file lock or
cross-process coordination: two instances or processes opening the same envelope
can interleave and lose a write. Runtime integration must keep one long-lived
owner instance, never construct one per action, and route every writer through it.

The envelope currently retains every committed operation with full `before` and
`after` records. A note edit of size B adds roughly `2B` plus identifier and
metadata bytes. Ack also rewrites the whole envelope. Until retention changes,
envelope size grows with history and the total bytes written grow quadratically
for repeated edits of a large note. No pending operation or replay receipt may
be capped, dropped or pruned. Bounded retention and compaction require a durable
attempt state and an agreed acknowledgement contract; they are prerequisites
before runtime cutover, not something this core guesses.

The core preserves unknown JSON fields when migrating or rewriting records. A
future TypeScript delta adapter must start from the loaded raw record and carry
its unknown fields into `after` rather than rebuilding records from known fields
only. That adapter is also a prerequisite for cutover and is not implemented yet.

Envelope replacement writes a temporary file in the same directory, synchronizes
it, renames it over the envelope, synchronizes the directory and reads the file
back. Failures before the rename leave the previous envelope authoritative.
Failure or process death after the rename can leave the new envelope committed
without a reply from the method; replaying the same operation ID resolves that.
The core documents these filesystem guarantees and does not promise survival of
storage or hardware failure.

`run.ts` builds, installs and launches on the booted `iPhone 18 Pro` simulator. The import takes a personal export and writes it into the app's container. Never commit that export.

Errors, traces, logs and metrics go to the Sentry project `chad-mobile` when `CHAD_MOBILE_SENTRY_DSN` is set in the untracked `.env.local`. Without it nothing is sent. Reminder titles and note text are never sent.

A reminder alerts at its due time, then at +30 minutes, +2 hours, +6 hours and
+24 hours. The due alert is Time Sensitive. Followups are active alerts that
respect Focus, only scheduled between 08:00 and 21:00 phone-local time. A
followup whose time falls outside that window moves to the next local 08:00, and
followups that land on the same instant for one reminder are collapsed to one.
The times are always calculated from the original due time and offset, so an
overdue reminder is not given new alerts relative to now and a deferred alert
does not move again on the next save. Explicit snooze changes the due time, so
the five alerts reanchor to it.

iOS keeps at most 64 pending local notifications per app. Every reminder's true
initial due alert is chosen before followups. `ios/NagPlanner.swift` is the pure
Foundation planner used by the notification adapter.
