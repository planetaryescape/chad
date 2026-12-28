# Cloud workspace

Cloud-safe task, note and catalog contracts mirror `src/plugins/todos`.
They do not import the Node plugin runtime.

## Public exports

- `TodoModel.ts` and `Todos.ts`: task schemas, `TodoError`, `Todos.layer`.
  `Todos` exposes capture, list, edit, setStatus, complete, cancel, reopen and
  atomic triage. A task has an optional `due` time in epoch milliseconds and an
  optional `repeat` of daily, weekly or monthly. Edit keeps either when it is
  omitted and clears it when it is null. Reopen returns a done or cancelled task
  to `todo`; every other change requires an open task.
- `Note.ts`: note schemas, `NoteError`, snapshot contract and summary projection.
- `MetadataModel.ts` and `Metadata.ts`: descriptive authorship and handoff
  schemas, and shared read, list and revision-guarded handoff operations.
  Metadata never grants execution permission.
- `Notes.ts`: `Notes.layer`, exposing capture, get, list, edit, archive and
  restore.
- `CatalogModel.ts`: catalog input/output schemas, snapshot contract,
  `CatalogError` and relationship identity rules.
- `Catalog.ts`: `Catalog.layer`, exposing get, query, neighborhood,
  createProject, editProject, archiveProject, restoreProject, createTag,
  renameTag, attachProject, detachProject, attachTag, detachTag,
  attachRelationship, detachRelationship, mapLegacyProject and
  unmapLegacyProject.
- `WorkspaceStore.ts`: validated `Workspace`, `WorkspaceError`,
  `WorkspaceStore` with read and optimistic commit, and the internal-service
  transaction helper. A commit uses the revision in its `before` snapshot.
- `D1WorkspaceStore.ts`: `layer`, providing `WorkspaceStore` from `D1Binding`.
  This is the only workspace module consuming the raw binding.
- `Live.ts`: `layer`, providing all four domain services and `WorkspaceStore`,
  requiring `D1Binding`.
- `schema.ts`: Drizzle tables for migration generation.
- `Snapshots.ts`: `SnapshotBundle`, `SnapshotError` and `convertSnapshots`.
  Conversion parses the three version-1 local snapshots, rejects duplicate
  identities and invalid graphs, and returns task/note/catalog content for
  revision-guarded `WorkspaceStore.commit`. It does not authorize or perform
  a live import.

Dependency direction is runtime composition → services → domain contracts/store
capability. The D1 adapter implements the store capability and owns SQL and row
decoding. This adopts the inward dependency direction of the owner-selected
`backpine/effect-worker-mono` reference without adding executable workspaces.

## Atomicity

Compatibility snapshots page through task and note rows, and check the workspace
revision after paging. A concurrent workspace change fails the read with conflict
rather than returning a mixed snapshot. Commits diff rows
and send one transactional D1 batch. Its first statement checks the expected
workspace revision using the named `workspace_revision_guard` CHECK constraint.
A stale write fails before applying any changes. D1 rolls back the whole batch,
including a task triage or multi-record import.

The internal workspace revision guards competing mutations across Workers.
Task and note revisions, and the public catalog revision, remain distinct and
retain their existing behavior. Catalog no-ops do not increment either revision.
A concurrent unrelated mutation can also return conflict; callers should read
again, not blindly replay a mutation after an uncertain response.

Task and note authorship defaults to `unknown`, and handoff defaults to `none`.
Cloud MCP capture defaults unspecified authorship to `agent`; HTTP capture
defaults to `unknown`. Authorship is immutable after capture. Handoff changes
increment the record revision and never start work. Existing v1 task and note
outputs omit these fields and legacy edits preserve them. Metadata filtering is
available through its separate paged API, not through catalog queries. Catalog
project and tag associations remain separate operations.

The adapter does not retry writes. A lost response is resolved by reading the
stable record ID and revision. Saving content never starts execution.

## Migration input

Generate migrations from all exported tables in `schema.ts`, including
`workspace_state` and `workspace_write_guard`. Do not omit the named CHECK
constraint. No seed SQL is required: the consistent-read batch initializes
the singleton state row using conflict-safe insertion.

Identity guards are task/note/project/tag primary keys, unique normalized tag
name, composite membership, tag-assignment and relationship primary keys, and
the legacy-label primary key. Project and tag foreign keys protect associations;
polymorphic entity references and dependency cycles are validated through
the domain graph.

Secondary indexes cover task status/project with ID, note state/project with ID,
membership and tag-assignment entity references, and both relationship ends.

## Bounds and verification

Ordinary task and note operations read only their target rows. Lists scan bounded
ID-keyset pages and retain JavaScript Unicode filtering, with a revision check
around the scan. Sparse matches may require scanning many pages. Catalog and
memory still materialize the full graph through the compatibility snapshot;
this is an interim cost, not a completed graph refactor. Catalog collections
retain their existing limits. The version-1 import snapshot retains its original
500-task and 500-note limits independently of the runtime workspace.

Each row read or changed is schema-validated. An unrelated corrupt task or note
no longer blocks a targeted capture or edit. A list or compatibility snapshot
fails with `corrupt_store` when it encounters corruption, without silently
omitting or repairing the row. This changed isolation behavior requires
explicit review before production deployment.

For a single task or note capture or edit, the adapter uses two D1 round trips:
one four-statement target/state read batch and one three-statement guarded write
batch. A note get uses one four-statement read batch. These budgets do not
grow with workspace size. Triage uses the same two round trips but its write
batch adds one statement per changed task.

Each list uses two two-statement revision batches and at least one additional
round trip for a page of up to 100 candidate rows. Unicode substring filtering
runs on decoded candidates in JavaScript, so sparse matches can require a scan
of every remaining row and one extra empty page when the row count is an exact
multiple of 100. The returned page remains bounded; the number of scan round
trips is not constant.

`cloud/test/workspace.test.ts` exercises public services over the test D1
binding and parent-owned migrations. It covers durable sources and IDs,
uncertain-response readback, paging, archive behavior, stale and competing edits,
atomic triage rollback, relational write rollback, graph semantics, and capacity.
