# Projects, tags and relationships contract

This is the implementation contract for the additive catalog foundation. Existing
todo and note endpoints and payloads stay unchanged. The catalog describes work;
it never executes work or grants permission.

## Ownership and persistence

The todos plugin owns the catalog through the existing SQLite-backed
`PluginContext.store`. Existing `workspace` and `notes.workspace` snapshots are
unchanged. New metadata uses a versioned `catalog.workspace` snapshot. No daemon
table migration or reinterpretation of existing project strings is required.

The new Effect service is `Catalog` in `src/plugins/todos/Catalog.ts`; schemas and
schema-derived types are in `src/plugins/todos/CatalogModel.ts`.

## Public values

IDs use the existing note/todo identifier syntax. All timestamps are epoch
milliseconds. All arrays have deterministic order.

```ts
type Entity = { kind: "project" | "note" | "task"; id: string }
type Project = {
  id: string
  name: string
  description: string
  state: "active" | "archived"
  createdAt: number
  updatedAt: number
}
type Tag = { id: string; name: string; createdAt: number }
type Membership = { projectId: string; entity: Entity }
type TagAssignment = { tagId: string; entity: Entity }
type Relationship = {
  kind: "relates_to" | "implements" | "depends_on"
  from: Entity
  to: Entity
}
type LegacyMapping = { label: string; projectId: string }
type CatalogSnapshot = {
  revision: number
  projects: Project[]
  tags: Tag[]
  memberships: Membership[]
  tagAssignments: TagAssignment[]
  relationships: Relationship[]
  legacyMappings: LegacyMapping[]
}
```

An empty catalog has revision 1. Projects are named efforts, not repositories.
Names are trimmed, nonempty and at most 300 characters; descriptions are at most
16000 characters. Distinct projects may share a display name, but not an ID.

Tags are flat and use stable IDs. Input names are normalized with Unicode NFKC,
trimmed, internal whitespace collapsed to one space, and lowercased. Canonical
names are 1 to 80 characters. Creating a name already owned by another ID fails
with `conflict`; it never silently merges tags.

Membership entities may only be notes or tasks. A note or task may belong to
multiple projects. Memberships are the sole source of project associations,
not independent relationship edges.

`relates_to` connects any two different existing entities and is symmetric,
stored with the lexicographically smaller `kind:id` first. `implements` goes from task to note.
`depends_on` goes from task to a different task. Dependency cycles are rejected.
All referenced entities must already exist, including archived notes/projects
and completed/cancelled tasks. There are no run entities.

Archive and restore preserve all metadata and associations. There is no delete
operation in this foundation.

## Revision and mutation semantics

Every catalog mutation requires `expectedRevision`, the revision from the last
catalog read. The comparison and save are serialized together. Successful changes
increment the catalog revision exactly once. Existing note/task revisions are
not changed by catalog operations.

Exact duplicate creates with identical content, attaching an existing
association, and detaching an absent association return the current snapshot
without incrementing its revision, provided `expectedRevision` matches.
Unchanged edits, renames and lifecycle transitions are also no-ops.
Conflicting duplicate IDs fail. A stale revision always fails, even for a no-op.
After uncertain delivery, read the catalog before reconciling or retrying.

All mutations return the complete updated `CatalogSnapshot`.

| Service method       | REST POST path                     | Fields in addition to `expectedRevision` |
| -------------------- | ---------------------------------- | ---------------------------------------- |
| `createProject`      | `/api/catalog/project-create`      | `id`, `name`, `description`              |
| `editProject`        | `/api/catalog/project-edit`        | `id`, `name`, `description`              |
| `archiveProject`     | `/api/catalog/project-archive`     | `id`                                     |
| `restoreProject`     | `/api/catalog/project-restore`     | `id`                                     |
| `createTag`          | `/api/catalog/tag-create`          | `id`, `name`                             |
| `renameTag`          | `/api/catalog/tag-rename`          | `id`, `name`                             |
| `attachProject`      | `/api/catalog/project-attach`      | `projectId`, `entity`                    |
| `detachProject`      | `/api/catalog/project-detach`      | `projectId`, `entity`                    |
| `attachTag`          | `/api/catalog/tag-attach`          | `tagId`, `entity`                        |
| `detachTag`          | `/api/catalog/tag-detach`          | `tagId`, `entity`                        |
| `attachRelationship` | `/api/catalog/relationship-attach` | `kind`, `from`, `to`                     |
| `detachRelationship` | `/api/catalog/relationship-detach` | `kind`, `from`, `to`                     |
| `mapLegacyProject`   | `/api/catalog/legacy-map`          | `label`, `projectId`                     |
| `unmapLegacyProject` | `/api/catalog/legacy-unmap`        | `label`, `projectId`                     |

Legacy mappings are explicit aliases for later cataloging and display only.
They do not rewrite strings or create memberships, including for future captures.
A label has at most one mapping. Replacing it requires explicit unmap then map.

## Reads and shared filters

`Catalog.get({})`, exposed as `GET /api/catalog`, returns `CatalogSnapshot`.

`Catalog.query(input)`, exposed as `POST /api/catalog/query`, accepts:

```ts
type Query = {
  kinds?: ("project" | "note" | "task")[]
  projectId?: string
  tagIds?: string[]
  query?: string
  state?: "active" | "archived" | "all"
  taskStatus?: "todo" | "in_progress" | "waiting" | "done" | "cancelled"
  legacyProject?: string
  after?: string
  limit: number
}
type Node = {
  entity: Entity
  title: string
  excerpt: string
  state: string
  legacyProject: string | null
  projectIds: string[]
  tagIds: string[]
  revision: number
}
type QueryPage = {
  revision: number
  nodes: Node[]
  next: string | null
}
```

Filters combine with AND. `tagIds` means all specified tags. `projectId` means
explicit structured membership only. `legacyProject` means exact original
free-text project label only. Search is case-insensitive substring matching of
title/name and body/description. Default state is active; for tasks active means
not done/cancelled and archived means done/cancelled. `taskStatus` applies only
to task nodes. Node revisions are existing content revisions for notes/tasks
and catalog revision for projects.
An unknown `projectId` or tag filter fails with `not_found`. Missing neighborhood
roots also fail with `not_found`; an unknown reference is never silently dropped.

Order and cursor are lexicographic `kind:id`. `limit` is 1 to 100. Excerpts are
at most 240 characters. Reads return summaries, not full note bodies.

`Catalog.neighborhood(input)`, exposed as `POST /api/catalog/neighborhood`,
accepts `{ root: Entity, depth: number, limit: number }`, with depth 0 to 3 and
limit 1 to 100. It returns:

```ts
type Neighborhood = {
  revision: number
  nodes: Node[]
  relationships: Relationship[]
  memberships: Membership[]
  truncated: boolean
}
```

Traversal includes incoming/outgoing typed relationships and project memberships,
but does not connect unrelated entities merely because they share a tag.
The root is included. Breadth-first expansion uses deterministic entity order.
Edges include only endpoints present in `nodes`; memberships stay distinguishable
from typed relationships. `truncated` indicates nodes were omitted by the limit,
not simply that a depth boundary was reached.

## Boundaries and errors

New routes use existing gateway authentication, host/origin checks, body limits
and no-store policy. Unknown input fields are rejected.
Browser requests use the configured trusted private gateway identity. Cookies
alone do not authenticate, and the API does not create a new cookie session.
Browser POSTs require an approved origin; browser identity cannot authorize MCP.
Every catalog tool explicitly enables `Tool.Strict`. Its parameter codec also
validates the complete original object before structured decoding, so native
toolkit decoding cannot silently strip top-level or nested excess fields.
Rejected tool inputs preserve the catalog revision and use sanitized parameter
errors. MCP parameter refusals follow the existing `result.isError` convention,
not the REST error envelope.

Errors use `{ error: { reason } }`, with:

- HTTP 400: `invalid_input`
- HTTP 404: `not_found`
- HTTP 409: `conflict`, `invalid_transition`, `dependency_cycle`
- HTTP 503: `capacity`, `storage`, `corrupt_store`

The native chat toolkit and MCP expose the same service operations as
`catalog_get`, `catalog_query`, `catalog_neighborhood`, and mutation names such as
`catalog_project_create`, with identical JSON input and output shapes.

The snapshot bounds are 500 projects, 500 tags, 5000 memberships, 5000 tag
assignments, 5000 typed relationships and 500 legacy mappings. Existing note/task
bounds remain unchanged. Read expansion batches the bounded existing snapshots,
never one storage lookup per graph node.

## Persistence and verification notes

Each operation reads exactly three keys, independent of the number of matching
nodes or edges: `catalog.workspace`, `notes.workspace` and `workspace`. A changing
mutation adds one atomic key-value upsert; a no-op adds none. SQLite uses the
existing plugin key-value table's primary-key index for these point lookups.
Bounded snapshot decoding and in-memory traversal are deliberate at the existing
500-note/500-task scale, not an indexed full-text search engine.

The one catalog service instance serializes all REST, MCP and native operations.
The existing daemon volume lock remains the single-process ownership boundary.
Catalog revision checks and the catalog save share that serialization boundary.
Note/task edits retain their own existing serialization and revisions. A query
is not a transactionally frozen view of note/task content across pages; preserve
filters and refresh after content changes.

Success follows the durable catalog save. A lost response or storage
acknowledgement can leave a committed write: read the catalog and reconcile
before sending another mutation. Never retry with a different logical identity.
Malformed snapshots, duplicate IDs/names/associations, noncanonical stored edges,
dangling references and dependency cycles fail closed as `corrupt_store`, without
repairing, dropping or overwriting their saved bytes.

The isolated backend/dashboard fixture is
`test/daemon/dashboard-http.test.ts`. It starts the real gateway on a scoped
ephemeral loopback port with sample credentials and in-memory storage, checks
browser identity and cookie refusals, writes catalog data, follows query pages,
reads a bounded graph and verifies byte-identical note/todo API responses.
It does not contact the live gateway or leave a server running.

`test/unit/catalog.test.ts` exercises the real SQLite-backed plugin key-value
adapter, revision races, dependency rejection, no-op reconciliation, corruption,
capacity and a committed save whose acknowledgement is lost. It counts reads
through a delegating store adapter and checks SQLite's lookup plan. The budget
check was verified against an intentional per-task lookup regression, then
restored to the three-read implementation.

`test/daemon/catalog.test.ts` exercises native tools and daemon restart;
`test/daemon/todos-http.test.ts` exercises shared native/REST/MCP state, both
supported MCP protocol revisions and guarded input/error handling.
