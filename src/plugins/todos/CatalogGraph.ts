import * as C from "./CatalogModel.ts"
import type * as Note from "./Note.ts"
import type * as Todos from "./Todos.ts"

export const compare = (a: string, b: string) => (a < b ? -1 : Number(a > b))
const unique = <A>(values: ReadonlyArray<A>, key: (value: A) => string) =>
  new Set(values.map(key)).size === values.length

export const dependencyCycle = (
  relationships: ReadonlyArray<C.Relationship>,
) => {
  const edges = new Map<string, string[]>()
  for (const relationship of relationships) {
    if (relationship.kind !== "depends_on") continue
    const children = edges.get(relationship.from.id) ?? []
    children.push(relationship.to.id)
    edges.set(relationship.from.id, children)
  }
  const visited = new Set<string>()
  const visiting = new Set<string>()
  const visit = (id: string): boolean => {
    if (visiting.has(id)) return true
    if (visited.has(id)) return false
    visiting.add(id)
    for (const child of edges.get(id) ?? []) {
      if (visit(child)) return true
    }
    visiting.delete(id)
    visited.add(id)
    return false
  }
  return [...edges.keys()].some(visit)
}

export const validSnapshot = (
  catalog: C.Snapshot,
  notes: ReadonlyArray<Note.Note>,
  tasks: ReadonlyArray<Todos.Todo>,
) => {
  const entities = new Set([
    ...catalog.projects.map((project) =>
      C.key({ kind: "project", id: project.id }),
    ),
    ...notes.map((note) => C.key({ kind: "note", id: note.id })),
    ...tasks.map((task) => C.key({ kind: "task", id: task.id })),
  ])
  const projects = new Set(catalog.projects.map((project) => project.id))
  const tags = new Set(catalog.tags.map((tag) => tag.id))
  return (
    unique(notes, (note) => note.id) &&
    unique(tasks, (task) => task.id) &&
    unique(catalog.projects, (project) => project.id) &&
    unique(catalog.tags, (tag) => tag.id) &&
    unique(catalog.tags, (tag) => tag.name) &&
    unique(catalog.memberships, C.membershipKey) &&
    unique(catalog.tagAssignments, C.assignmentKey) &&
    unique(catalog.relationships, C.relationshipKey) &&
    unique(catalog.legacyMappings, (mapping) => mapping.label) &&
    catalog.projects.every(
      (project) => project.updatedAt >= project.createdAt,
    ) &&
    catalog.memberships.every(
      (membership) =>
        projects.has(membership.projectId) &&
        entities.has(C.key(membership.entity)),
    ) &&
    catalog.tagAssignments.every(
      (assignment) =>
        tags.has(assignment.tagId) && entities.has(C.key(assignment.entity)),
    ) &&
    catalog.legacyMappings.every((mapping) =>
      projects.has(mapping.projectId),
    ) &&
    catalog.relationships.every(
      (relationship) =>
        C.validRelationship(relationship) &&
        entities.has(C.key(relationship.from)) &&
        entities.has(C.key(relationship.to)) &&
        C.relationshipKey(relationship) ===
          C.relationshipKey(C.canonicalRelationship(relationship)),
    ) &&
    !dependencyCycle(catalog.relationships)
  )
}

export const ordered = (catalog: C.Snapshot): C.Snapshot => ({
  ...catalog,
  projects: [...catalog.projects].sort((a, b) => compare(a.id, b.id)),
  tags: [...catalog.tags].sort((a, b) => compare(a.id, b.id)),
  memberships: [...catalog.memberships].sort((a, b) =>
    compare(C.membershipKey(a), C.membershipKey(b)),
  ),
  tagAssignments: [...catalog.tagAssignments].sort((a, b) =>
    compare(C.assignmentKey(a), C.assignmentKey(b)),
  ),
  relationships: [...catalog.relationships].sort((a, b) =>
    compare(C.relationshipKey(a), C.relationshipKey(b)),
  ),
  legacyMappings: [...catalog.legacyMappings].sort((a, b) =>
    compare(a.label, b.label),
  ),
})

export const nodes = (
  catalog: C.Snapshot,
  notes: ReadonlyArray<Note.Note>,
  tasks: ReadonlyArray<Todos.Todo>,
) => {
  const memberships = new Map<string, string[]>()
  const assignments = new Map<string, string[]>()
  for (const membership of catalog.memberships) {
    const id = C.key(membership.entity)
    const projects = memberships.get(id) ?? []
    projects.push(membership.projectId)
    memberships.set(id, projects)
  }
  for (const assignment of catalog.tagAssignments) {
    const id = C.key(assignment.entity)
    const tags = assignments.get(id) ?? []
    tags.push(assignment.tagId)
    assignments.set(id, tags)
  }
  const entries: Array<{ node: C.Node; text: string }> = []
  const add = (node: Omit<C.Node, "projectIds" | "tagIds">, text: string) =>
    entries.push({
      node: {
        ...node,
        projectIds: (memberships.get(C.key(node.entity)) ?? []).sort(compare),
        tagIds: (assignments.get(C.key(node.entity)) ?? []).sort(compare),
      },
      text: `${node.title}\n${text}`.toLowerCase(),
    })
  for (const project of catalog.projects) {
    add(
      {
        entity: { kind: "project", id: project.id },
        title: project.name,
        excerpt: project.description.slice(0, 240),
        state: project.state,
        legacyProject: null,
        revision: catalog.revision,
      },
      project.description,
    )
  }
  for (const note of notes) {
    add(
      {
        entity: { kind: "note", id: note.id },
        title: note.title,
        excerpt: note.body.slice(0, 240),
        state: note.state,
        legacyProject: note.project,
        revision: note.revision,
      },
      note.body,
    )
  }
  for (const task of tasks) {
    add(
      {
        entity: { kind: "task", id: task.id },
        title: task.title,
        excerpt: task.description.slice(0, 240),
        state: task.status,
        legacyProject: task.project,
        revision: task.revision,
      },
      task.description,
    )
  }
  return entries.sort((a, b) =>
    compare(C.key(a.node.entity), C.key(b.node.entity)),
  )
}
export type Entries = ReturnType<typeof nodes>

export const query = (
  catalog: C.Snapshot,
  entries: Entries,
  input: C.Query,
): typeof C.Page.Type => {
  const state = input.state ?? "active"
  const search = input.query?.toLowerCase()
  const filtered = entries.filter(({ node, text }) => {
    const archived =
      node.state === "archived" ||
      node.state === "done" ||
      node.state === "cancelled"
    return (
      (input.kinds === undefined || input.kinds.includes(node.entity.kind)) &&
      (input.projectId === undefined ||
        node.projectIds.includes(input.projectId)) &&
      (input.tagIds === undefined ||
        input.tagIds.every((id) => node.tagIds.includes(id))) &&
      (search === undefined || text.includes(search)) &&
      (state === "all" || archived === (state === "archived")) &&
      (input.taskStatus === undefined ||
        node.entity.kind !== "task" ||
        node.state === input.taskStatus) &&
      (input.legacyProject === undefined ||
        node.legacyProject === input.legacyProject) &&
      (input.after === undefined || C.key(node.entity) > input.after)
    )
  })
  const page = filtered.slice(0, input.limit).map(({ node }) => node)
  const last = page.at(-1)
  return {
    revision: catalog.revision,
    nodes: page,
    next:
      filtered.length > input.limit && last !== undefined
        ? C.key(last.entity)
        : null,
  }
}

export const neighborhood = (
  catalog: C.Snapshot,
  entries: Entries,
  input: C.NeighborhoodInput,
): typeof C.Neighborhood.Type => {
  const adjacency = new Map<string, Set<string>>()
  const connect = (from: C.Entity, to: C.Entity) => {
    const left = C.key(from)
    const right = C.key(to)
    const neighbors = adjacency.get(left) ?? new Set<string>()
    neighbors.add(right)
    adjacency.set(left, neighbors)
  }
  for (const relationship of catalog.relationships) {
    connect(relationship.from, relationship.to)
    connect(relationship.to, relationship.from)
  }
  for (const membership of catalog.memberships) {
    const project: C.Entity = { kind: "project", id: membership.projectId }
    connect(membership.entity, project)
    connect(project, membership.entity)
  }
  const found = new Set([C.key(input.root)])
  let frontier = [...found]
  let truncated = false
  for (let depth = 0; depth < input.depth; depth++) {
    const candidates = new Set<string>()
    for (const id of frontier) {
      for (const neighbor of adjacency.get(id) ?? []) {
        if (!found.has(neighbor)) candidates.add(neighbor)
      }
    }
    const next: string[] = []
    for (const id of [...candidates].sort(compare)) {
      if (found.size === input.limit) {
        truncated = true
        continue
      }
      found.add(id)
      next.push(id)
    }
    frontier = next
    if (frontier.length === 0) break
  }
  return {
    revision: catalog.revision,
    nodes: entries
      .filter(({ node }) => found.has(C.key(node.entity)))
      .map(({ node }) => node),
    relationships: catalog.relationships.filter(
      (relationship) =>
        found.has(C.key(relationship.from)) &&
        found.has(C.key(relationship.to)),
    ),
    memberships: catalog.memberships.filter(
      (membership) =>
        found.has(C.key(membership.entity)) &&
        found.has(C.key({ kind: "project", id: membership.projectId })),
    ),
    truncated,
  }
}
