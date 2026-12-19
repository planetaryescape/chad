# Cloud workspace

Cloud-safe task, note and catalog contracts mirror `src/plugins/todos`.
They do not import the Node plugin runtime.

## Public exports

- `TodoModel.ts` and `Todos.ts`: task schemas, `TodoError`, `Todos.layer`.
  `Todos` exposes capture, list, edit, setStatus, complete, cancel and atomic
  triage.
- `Note.ts`: note schemas, `NoteError`, snapshot contract and summary projection.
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
- `Live.ts`: `layer`, providing all three domain services and `WorkspaceStore`,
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

Reads use one D1 batch for a consistent workspace snapshot. Commits diff rows
and send one transactional D1 batch. Its first statement checks the expected
workspace revision using the named `workspace_revision_guard` CHECK constraint.
A stale write fails before applying any changes. D1 rolls back the whole batch,
including a task triage or multi-record import.

The internal workspace revision guards competing mutations across Workers.
Task and note revisions, and the public catalog revision, remain distinct and
retain their existing behavior. Catalog no-ops do not increment either revision.
A concurrent unrelated mutation can also return conflict; callers should read
again, not blindly replay a mutation after an uncertain response.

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

The compatibility store deliberately reads the bounded existing workspace, not
an unbounded scan: 500 tasks, 500 notes, 500 projects, 500 tags, 500 legacy labels,
and 5,000 entries in each association/relationship collection. Each SELECT
requests its capacity plus one so corrupt over-capacity data fails decoding.
One read has ten statements in one D1 round trip, regardless of returned page
size. A mutation adds one commit round trip with two guard/state statements plus
one statement per changed or deleted relational record. No query runs per
returned task or graph node.

Public lists preserve stable ID keyset cursors and bounded pages. Filtering is
in memory over the capacity-bounded snapshot to preserve JavaScript Unicode
search and graph semantics. This is not a claim of index-backed page filtering
or a proven production latency budget. An SQL read projection can replace the
snapshot path if measured latency justifies it without changing the service API.

`cloud/test/workspace.test.ts` exercises public services over the test D1
binding and parent-owned migrations. It covers durable sources and IDs,
uncertain-response readback, paging, archive behavior, stale and competing edits,
atomic triage rollback, relational write rollback, graph semantics, and capacity.
