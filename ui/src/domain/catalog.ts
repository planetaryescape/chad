import { UiSchema } from "@effect/ui"
import { Schema } from "effect"
import type * as Shared from "../../../src/plugins/todos/CatalogModel.ts"

const Identifier = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/),
)
const Revision = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
)
const Cursor = Schema.String.check(
  Schema.isPattern(/^(?:project|note|task):[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/),
)
const TagName = Schema.String.check(
  Schema.isBetweenLength(1, 80),
  Schema.makeFilter(
    (name) =>
      name.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase() ===
      name,
  ),
)
export const Entity = Schema.Struct({
  kind: Schema.Literals(["project", "note", "task"]),
  id: Identifier,
}) satisfies Schema.Schema<Shared.Entity>
export type Entity = typeof Entity.Type
export const Project = Schema.Struct({
  id: Identifier,
  name: Schema.String.check(Schema.isBetweenLength(1, 300), Schema.isTrimmed()),
  description: Schema.String.check(Schema.isMaxLength(16000)),
  state: Schema.Literals(["active", "archived"]),
  createdAt: Schema.Natural,
  updatedAt: Schema.Natural,
}) satisfies Schema.Schema<Shared.Project>
const Relationship = Schema.Struct({
  kind: Schema.Literals(["relates_to", "implements", "depends_on"]),
  from: Entity,
  to: Entity,
}) satisfies Schema.Schema<Shared.Relationship>
const Member = Schema.Struct({
  kind: Schema.Literals(["note", "task"]),
  id: Identifier,
})
const Membership = Schema.Struct({ projectId: Identifier, entity: Member })
export const Snapshot = Schema.Struct({
  revision: Revision,
  projects: Schema.Array(Project).check(Schema.isMaxLength(500)),
  tags: Schema.Array(
    Schema.Struct({
      id: Identifier,
      name: TagName,
      createdAt: Schema.Natural,
    }),
  ).check(Schema.isMaxLength(500)),
  memberships: Schema.Array(Membership).check(Schema.isMaxLength(5000)),
  tagAssignments: Schema.Array(
    Schema.Struct({ tagId: Identifier, entity: Entity }),
  ).check(Schema.isMaxLength(5000)),
  relationships: Schema.Array(Relationship).check(Schema.isMaxLength(5000)),
  legacyMappings: Schema.Array(
    Schema.Struct({ label: Identifier, projectId: Identifier }),
  ).check(Schema.isMaxLength(500)),
}) satisfies Schema.Schema<Shared.Snapshot>
export type Snapshot = typeof Snapshot.Type
const Node = Schema.Struct({
  entity: Entity,
  title: Project.fields.name,
  excerpt: Schema.String.check(Schema.isMaxLength(240)),
  state: Schema.Literals([
    "active",
    "archived",
    "todo",
    "in_progress",
    "waiting",
    "done",
    "cancelled",
  ]),
  legacyProject: Schema.NullOr(Identifier),
  projectIds: Schema.Array(Identifier),
  tagIds: Schema.Array(Identifier),
  revision: Revision,
}) satisfies Schema.Schema<Shared.Node>
export const Page = Schema.Struct({
  revision: Revision,
  nodes: Schema.Array(Node),
  next: Schema.NullOr(Cursor),
}) satisfies Schema.Schema<typeof Shared.Page.Type>
export type Node = (typeof Page.Type.nodes)[number]
export const Neighborhood = Schema.Struct({
  revision: Revision,
  nodes: Schema.Array(Node),
  relationships: Schema.Array(Relationship),
  memberships: Schema.Array(Membership),
  truncated: Schema.Boolean,
}) satisfies Schema.Schema<typeof Shared.Neighborhood.Type>
export const Filters = Schema.Struct({
  query: Schema.String,
  projectId: Schema.String,
  tagId: Schema.String,
  legacyProject: Schema.String,
  state: Schema.Literals(["active", "archived", "all"]),
  kind: Schema.Literals(["all", "note", "task", "project"]),
})
export type Filters = typeof Filters.Type
export const QueryInput = Schema.Struct({
  kinds: Schema.optionalKey(
    Schema.Array(Entity.fields.kind).check(Schema.isBetweenLength(1, 3)),
  ),
  projectId: Schema.optionalKey(Identifier),
  tagIds: Schema.optionalKey(
    Schema.Array(Identifier).check(Schema.isMaxLength(100)),
  ),
  query: Schema.optionalKey(
    Schema.String.check(Schema.isBetweenLength(1, 200), Schema.isTrimmed()),
  ),
  state: Schema.optionalKey(Filters.fields.state),
  taskStatus: Schema.optionalKey(
    Schema.Literals(["todo", "in_progress", "waiting", "done", "cancelled"]),
  ),
  legacyProject: Schema.optionalKey(Identifier),
  after: Schema.optionalKey(Cursor),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
}) satisfies Schema.Schema<Shared.Query>
export const queryInput = (filters: Filters, after: string | null) => ({
  limit: 50,
  state: filters.state,
  ...(filters.query.trim() === "" ? {} : { query: filters.query.trim() }),
  ...(filters.projectId === "" ? {} : { projectId: filters.projectId }),
  ...(filters.tagId === "" ? {} : { tagIds: [filters.tagId] }),
  ...(filters.legacyProject.trim() === ""
    ? {}
    : { legacyProject: filters.legacyProject.trim() }),
  ...(filters.kind === "all" ? {} : { kinds: [filters.kind] }),
  ...(after === null ? {} : { after }),
})
const revision = { expectedRevision: Revision }
const projectContent = {
  id: Identifier,
  name: Project.fields.name,
  description: Project.fields.description,
}
export const Operation = UiSchema.TaggedEnum({
  "project-create": { ...revision, ...projectContent },
  "project-edit": { ...revision, ...projectContent },
  "project-archive": { ...revision, id: Identifier },
  "project-restore": { ...revision, id: Identifier },
  "tag-create": {
    ...revision,
    id: Identifier,
    name: Schema.String.check(Schema.isBetweenLength(1, 1000)),
  },
  "project-attach": { ...revision, ...Membership.fields },
  "project-detach": { ...revision, ...Membership.fields },
  "tag-attach": { ...revision, tagId: Identifier, entity: Entity },
  "tag-detach": { ...revision, tagId: Identifier, entity: Entity },
  "relationship-attach": { ...revision, ...Relationship.fields },
  "relationship-detach": { ...revision, ...Relationship.fields },
})
export type Operation = typeof Operation.Type
export const FailureReason = Schema.Literals([
  "invalid_input",
  "not_found",
  "conflict",
  "invalid_transition",
  "dependency_cycle",
  "capacity",
  "storage",
  "corrupt_store",
  "unknown",
])
export type FailureReason = typeof FailureReason.Type
export const ErrorEnvelope = Schema.Struct({
  error: Schema.Struct({ reason: FailureReason }),
})
export class CatalogError extends Schema.TaggedError<CatalogError>()(
  "CatalogError",
  {
    reason: FailureReason,
  },
) {}
export const failureText: Record<FailureReason, string> = {
  invalid_input:
    "The server rejected these fields. Refresh before making another change.",
  not_found: "An entity no longer exists. Refresh to inspect saved records.",
  conflict:
    "The catalog changed elsewhere. Refresh to inspect current records before submitting again.",
  invalid_transition: "This change is not allowed for the saved records.",
  dependency_cycle:
    "This dependency would create a cycle. Nothing was retried.",
  capacity: "The catalog is at capacity. Nothing was retried.",
  storage:
    "Storage could not confirm the result. Refresh and inspect before another change.",
  corrupt_store:
    "The catalog needs repair. Do not assume this change was saved.",
  unknown: "The outcome is unknown. Refresh and inspect before another change.",
}
export const entityKey = (entity: Entity) => `${entity.kind}:${entity.id}`
export const sameEntity = (a: Entity, b: Entity) =>
  a.kind === b.kind && a.id === b.id
