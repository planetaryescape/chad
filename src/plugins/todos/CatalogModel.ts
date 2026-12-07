import { Schema } from "effect"
import { Identifier } from "./Note.ts"
import { Status } from "./Todos.ts"

export { Identifier }
export const Revision = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
)
const Timestamp = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
export const Kind = Schema.Literals(["project", "note", "task"])
export const Entity = Schema.Struct({ kind: Kind, id: Identifier })
export type Entity = typeof Entity.Type
export const Member = Schema.Struct({
  kind: Schema.Literals(["note", "task"]),
  id: Identifier,
})
export const State = Schema.Literals(["active", "archived"])
const content = {
  name: Schema.String.check(Schema.isBetweenLength(1, 300), Schema.isTrimmed()),
  description: Schema.String.check(Schema.isMaxLength(16000)),
}
export const Project = Schema.Struct({
  id: Identifier,
  ...content,
  state: State,
  createdAt: Timestamp,
  updatedAt: Timestamp,
})
export type Project = typeof Project.Type
export const normalizeTag = (name: string) =>
  name.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase()
export const TagName = Schema.String.check(
  Schema.isBetweenLength(1, 80),
  Schema.makeFilter((name) => normalizeTag(name) === name),
)
const TagInput = Schema.String.check(Schema.isBetweenLength(1, 1000))
export const Tag = Schema.Struct({
  id: Identifier,
  name: TagName,
  createdAt: Timestamp,
})
export const Membership = Schema.Struct({
  projectId: Identifier,
  entity: Member,
})
export type Membership = typeof Membership.Type
export const TagAssignment = Schema.Struct({
  tagId: Identifier,
  entity: Entity,
})
export type TagAssignment = typeof TagAssignment.Type
export const RelationshipKind = Schema.Literals([
  "relates_to",
  "implements",
  "depends_on",
])
export const Relationship = Schema.Struct({
  kind: RelationshipKind,
  from: Entity,
  to: Entity,
})
export type Relationship = typeof Relationship.Type
export const LegacyMapping = Schema.Struct({
  label: Identifier,
  projectId: Identifier,
})
export const Snapshot = Schema.Struct({
  revision: Revision,
  projects: Schema.Array(Project).check(Schema.isMaxLength(500)),
  tags: Schema.Array(Tag).check(Schema.isMaxLength(500)),
  memberships: Schema.Array(Membership).check(Schema.isMaxLength(5000)),
  tagAssignments: Schema.Array(TagAssignment).check(Schema.isMaxLength(5000)),
  relationships: Schema.Array(Relationship).check(Schema.isMaxLength(5000)),
  legacyMappings: Schema.Array(LegacyMapping).check(Schema.isMaxLength(500)),
})
export type Snapshot = typeof Snapshot.Type
export const Stored = Schema.Struct({
  version: Schema.Literal(1),
  catalog: Snapshot,
})
export const Get = Schema.Record(Schema.String, Schema.Never)
const guard = { expectedRevision: Revision }
export const CreateProject = Schema.Struct({
  ...guard,
  id: Identifier,
  ...content,
})
export type CreateProject = typeof CreateProject.Type
export const ProjectTarget = Schema.Struct({ ...guard, id: Identifier })
export type ProjectTarget = typeof ProjectTarget.Type
export const CreateTag = Schema.Struct({
  ...guard,
  id: Identifier,
  name: TagInput,
})
export type CreateTag = typeof CreateTag.Type
export const ProjectAssociation = Schema.Struct({
  ...guard,
  ...Membership.fields,
})
export type ProjectAssociation = typeof ProjectAssociation.Type
export const TagAssociation = Schema.Struct({
  ...guard,
  ...TagAssignment.fields,
})
export type TagAssociation = typeof TagAssociation.Type
export const RelationshipAssociation = Schema.Struct({
  ...guard,
  ...Relationship.fields,
})
export type RelationshipAssociation = typeof RelationshipAssociation.Type
export const LegacyAssociation = Schema.Struct({
  ...guard,
  ...LegacyMapping.fields,
})
export type LegacyAssociation = typeof LegacyAssociation.Type
const Limit = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))
const Cursor = Schema.String.check(
  Schema.isPattern(/^(?:project|note|task):[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/),
)
export const Query = Schema.Struct({
  kinds: Schema.optionalKey(
    Schema.Array(Kind).check(Schema.isBetweenLength(1, 3)),
  ),
  projectId: Schema.optionalKey(Identifier),
  tagIds: Schema.optionalKey(
    Schema.Array(Identifier).check(Schema.isMaxLength(100)),
  ),
  query: Schema.optionalKey(
    Schema.String.check(Schema.isBetweenLength(1, 200), Schema.isTrimmed()),
  ),
  state: Schema.optionalKey(Schema.Literals(["active", "archived", "all"])),
  taskStatus: Schema.optionalKey(Status),
  legacyProject: Schema.optionalKey(Identifier),
  after: Schema.optionalKey(Cursor),
  limit: Limit,
})
export type Query = typeof Query.Type
export const Node = Schema.Struct({
  entity: Entity,
  title: content.name,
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
})
export type Node = typeof Node.Type
export const Page = Schema.Struct({
  revision: Revision,
  nodes: Schema.Array(Node),
  next: Schema.NullOr(Cursor),
})
export const NeighborhoodInput = Schema.Struct({
  root: Entity,
  depth: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
  limit: Limit,
})
export type NeighborhoodInput = typeof NeighborhoodInput.Type
export const Neighborhood = Schema.Struct({
  revision: Revision,
  nodes: Schema.Array(Node),
  relationships: Schema.Array(Relationship),
  memberships: Schema.Array(Membership),
  truncated: Schema.Boolean,
})
export class CatalogError extends Schema.TaggedError<CatalogError>()(
  "CatalogError",
  {
    reason: Schema.Literals([
      "invalid_input",
      "not_found",
      "conflict",
      "invalid_transition",
      "dependency_cycle",
      "capacity",
      "storage",
      "corrupt_store",
    ]),
  },
) {}

export const key = (entity: Entity) => `${entity.kind}:${entity.id}`
export const membershipKey = (membership: Membership) =>
  `${membership.projectId}/${key(membership.entity)}`
export const assignmentKey = (assignment: TagAssignment) =>
  `${assignment.tagId}/${key(assignment.entity)}`
export const relationshipKey = (relationship: Relationship) =>
  `${relationship.kind}/${key(relationship.from)}/${key(relationship.to)}`
export const canonicalRelationship = (
  relationship: Relationship,
): Relationship =>
  relationship.kind === "relates_to" &&
  key(relationship.from) > key(relationship.to)
    ? { kind: relationship.kind, from: relationship.to, to: relationship.from }
    : relationship
export const validRelationship = (relationship: Relationship) => {
  if (key(relationship.from) === key(relationship.to)) return false
  switch (relationship.kind) {
    case "relates_to":
      return true
    case "implements":
      return (
        relationship.from.kind === "task" && relationship.to.kind === "note"
      )
    case "depends_on":
      return (
        relationship.from.kind === "task" && relationship.to.kind === "task"
      )
  }
}
