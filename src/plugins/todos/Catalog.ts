import { Context, DateTime, Effect, Layer, Schema, Semaphore } from "effect"
import { PluginContext } from "../../Plugin.ts"
import * as C from "./CatalogModel.ts"
import * as Graph from "./CatalogGraph.ts"
import * as Notes from "./Notes.ts"
import * as Todos from "./Todos.ts"

type Mutation<A> = (input: A) => Effect.Effect<C.Snapshot, C.CatalogError>
export class Catalog extends Context.Service<
  Catalog,
  {
    readonly get: (
      input: typeof C.Get.Type,
    ) => Effect.Effect<C.Snapshot, C.CatalogError>
    readonly query: (
      input: C.Query,
    ) => Effect.Effect<typeof C.Page.Type, C.CatalogError>
    readonly neighborhood: (
      input: C.NeighborhoodInput,
    ) => Effect.Effect<typeof C.Neighborhood.Type, C.CatalogError>
    readonly createProject: Mutation<C.CreateProject>
    readonly editProject: Mutation<C.CreateProject>
    readonly archiveProject: Mutation<C.ProjectTarget>
    readonly restoreProject: Mutation<C.ProjectTarget>
    readonly createTag: Mutation<C.CreateTag>
    readonly renameTag: Mutation<C.CreateTag>
    readonly attachProject: Mutation<C.ProjectAssociation>
    readonly detachProject: Mutation<C.ProjectAssociation>
    readonly attachTag: Mutation<C.TagAssociation>
    readonly detachTag: Mutation<C.TagAssociation>
    readonly attachRelationship: Mutation<C.RelationshipAssociation>
    readonly detachRelationship: Mutation<C.RelationshipAssociation>
    readonly mapLegacyProject: Mutation<C.LegacyAssociation>
    readonly unmapLegacyProject: Mutation<C.LegacyAssociation>
  }
>()("chad/plugins/todos/Catalog") {
  static readonly layer = Layer.effect(
    Catalog,
    Effect.gen(function* () {
      const { store } = yield* PluginContext
      const lock = yield* Semaphore.make(1)
      const locked = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Semaphore.withPermit(lock, effect)
      const parse = <A>(schema: Schema.ConstraintDecoder<A>, input: unknown) =>
        Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(
          input,
        ).pipe(
          Effect.mapError(
            () => new C.CatalogError({ reason: "invalid_input" }),
          ),
        )
      const readValue = Effect.fnUntraced(function* <A>(
        key: string,
        schema: Schema.ConstraintDecoder<A>,
        empty: A,
      ) {
        const saved = yield* store
          .get(key)
          .pipe(
            Effect.mapError(() => new C.CatalogError({ reason: "storage" })),
          )
        if (saved === undefined) return empty
        return yield* Schema.decodeEffect(Schema.fromJsonString(schema), {
          onExcessProperty: "error",
        })(saved).pipe(
          Effect.mapError(
            () => new C.CatalogError({ reason: "corrupt_store" }),
          ),
        )
      })
      const read = Effect.gen(function* () {
        const empty: C.Snapshot = {
          revision: 1,
          projects: [],
          tags: [],
          memberships: [],
          tagAssignments: [],
          relationships: [],
          legacyMappings: [],
        }
        const [saved, notes, tasks] = yield* Effect.all(
          [
            readValue("catalog.workspace", C.Stored, {
              version: 1,
              catalog: empty,
            }),
            readValue("notes.workspace", Notes.Snapshot, {
              version: 1,
              notes: [],
            }),
            readValue("workspace", Todos.Snapshot, { version: 1, tasks: [] }),
          ],
          { concurrency: 3 },
        )
        if (!Graph.validSnapshot(saved.catalog, notes.notes, tasks.tasks)) {
          return yield* new C.CatalogError({ reason: "corrupt_store" })
        }
        return {
          catalog: Graph.ordered(saved.catalog),
          entries: Graph.nodes(saved.catalog, notes.notes, tasks.tasks),
        }
      })
      const requireProject = (catalog: C.Snapshot, id: string) => {
        const project = catalog.projects.find((entry) => entry.id === id)
        return project === undefined
          ? Effect.fail(new C.CatalogError({ reason: "not_found" }))
          : Effect.succeed(project)
      }
      const requireEntity = (entries: Graph.Entries, entity: C.Entity) =>
        entries.some(({ node }) => C.key(node.entity) === C.key(entity))
          ? Effect.void
          : Effect.fail(new C.CatalogError({ reason: "not_found" }))
      const mutate = <A extends { readonly expectedRevision: number }>(
        name: string,
        schema: Schema.ConstraintDecoder<A>,
        change: (
          input: A,
          catalog: C.Snapshot,
          entries: Graph.Entries,
        ) => Effect.Effect<C.Snapshot, C.CatalogError>,
      ) =>
        Effect.fn(`Catalog.${name}`)(function* (input: A) {
          const parsed = yield* parse(schema, input)
          const { catalog, entries } = yield* read
          if (catalog.revision !== parsed.expectedRevision) {
            return yield* new C.CatalogError({ reason: "conflict" })
          }
          const candidate = yield* change(parsed, catalog, entries)
          if (candidate === catalog) return catalog
          if (catalog.revision === Number.MAX_SAFE_INTEGER) {
            return yield* new C.CatalogError({ reason: "capacity" })
          }
          const updated = Graph.ordered({
            ...candidate,
            revision: catalog.revision + 1,
          })
          const encoded = yield* Schema.encodeEffect(
            Schema.fromJsonString(C.Stored),
          )({
            version: 1,
            catalog: updated,
          }).pipe(
            Effect.mapError(() => new C.CatalogError({ reason: "capacity" })),
          )
          yield* store
            .set("catalog.workspace", encoded)
            .pipe(
              Effect.mapError(() => new C.CatalogError({ reason: "storage" })),
            )
          return updated
        }, locked)
      const setState = (state: typeof C.State.Type) =>
        mutate(
          state === "active" ? "restoreProject" : "archiveProject",
          C.ProjectTarget,
          Effect.fnUntraced(function* (input, catalog) {
            const project = yield* requireProject(catalog, input.id)
            if (project.state === state) return catalog
            const now = DateTime.toEpochMillis(yield* DateTime.now)
            return {
              ...catalog,
              projects: catalog.projects.map((entry) =>
                entry.id === input.id
                  ? {
                      ...entry,
                      state,
                      updatedAt: Math.max(now, entry.updatedAt),
                    }
                  : entry,
              ),
            }
          }),
        )
      const projectAssociation = (attach: boolean) =>
        mutate(
          attach ? "attachProject" : "detachProject",
          C.ProjectAssociation,
          Effect.fnUntraced(function* (input, catalog, entries) {
            yield* requireProject(catalog, input.projectId)
            yield* requireEntity(entries, input.entity)
            const membership: C.Membership = {
              projectId: input.projectId,
              entity: input.entity,
            }
            const exists = catalog.memberships.some(
              (entry) => C.membershipKey(entry) === C.membershipKey(membership),
            )
            if (exists === attach) return catalog
            return {
              ...catalog,
              memberships: attach
                ? [...catalog.memberships, membership]
                : catalog.memberships.filter(
                    (entry) =>
                      C.membershipKey(entry) !== C.membershipKey(membership),
                  ),
            }
          }),
        )
      const tagAssociation = (attach: boolean) =>
        mutate(
          attach ? "attachTag" : "detachTag",
          C.TagAssociation,
          Effect.fnUntraced(function* (input, catalog, entries) {
            if (!catalog.tags.some((tag) => tag.id === input.tagId)) {
              return yield* new C.CatalogError({ reason: "not_found" })
            }
            yield* requireEntity(entries, input.entity)
            const assignment: C.TagAssignment = {
              tagId: input.tagId,
              entity: input.entity,
            }
            const exists = catalog.tagAssignments.some(
              (entry) => C.assignmentKey(entry) === C.assignmentKey(assignment),
            )
            if (exists === attach) return catalog
            return {
              ...catalog,
              tagAssignments: attach
                ? [...catalog.tagAssignments, assignment]
                : catalog.tagAssignments.filter(
                    (entry) =>
                      C.assignmentKey(entry) !== C.assignmentKey(assignment),
                  ),
            }
          }),
        )
      const relationshipAssociation = (attach: boolean) =>
        mutate(
          attach ? "attachRelationship" : "detachRelationship",
          C.RelationshipAssociation,
          Effect.fnUntraced(function* (input, catalog, entries) {
            const relationship = C.canonicalRelationship({
              kind: input.kind,
              from: input.from,
              to: input.to,
            })
            if (!C.validRelationship(relationship)) {
              return yield* new C.CatalogError({ reason: "invalid_input" })
            }
            yield* requireEntity(entries, relationship.from)
            yield* requireEntity(entries, relationship.to)
            const exists = catalog.relationships.some(
              (entry) =>
                C.relationshipKey(entry) === C.relationshipKey(relationship),
            )
            if (exists === attach) return catalog
            const relationships = attach
              ? [...catalog.relationships, relationship]
              : catalog.relationships.filter(
                  (entry) =>
                    C.relationshipKey(entry) !==
                    C.relationshipKey(relationship),
                )
            if (Graph.dependencyCycle(relationships)) {
              return yield* new C.CatalogError({ reason: "dependency_cycle" })
            }
            return { ...catalog, relationships }
          }),
        )
      const legacyAssociation = (attach: boolean) =>
        mutate(
          attach ? "mapLegacyProject" : "unmapLegacyProject",
          C.LegacyAssociation,
          Effect.fnUntraced(function* (input, catalog) {
            yield* requireProject(catalog, input.projectId)
            const existing = catalog.legacyMappings.find(
              (entry) => entry.label === input.label,
            )
            if (
              existing !== undefined &&
              existing.projectId !== input.projectId
            ) {
              return yield* new C.CatalogError({ reason: "conflict" })
            }
            if ((existing !== undefined) === attach) return catalog
            return {
              ...catalog,
              legacyMappings: attach
                ? [
                    ...catalog.legacyMappings,
                    { label: input.label, projectId: input.projectId },
                  ]
                : catalog.legacyMappings.filter(
                    (entry) => entry.label !== input.label,
                  ),
            }
          }),
        )
      const tagChange = (create: boolean) =>
        mutate(
          create ? "createTag" : "renameTag",
          C.CreateTag,
          Effect.fnUntraced(function* (input, catalog) {
            const name = yield* parse(C.TagName, C.normalizeTag(input.name))
            const existing = catalog.tags.find((tag) => tag.id === input.id)
            if (!create && existing === undefined) {
              return yield* new C.CatalogError({ reason: "not_found" })
            }
            if (
              catalog.tags.some(
                (tag) => tag.name === name && tag.id !== input.id,
              )
            ) {
              return yield* new C.CatalogError({ reason: "conflict" })
            }
            if (existing?.name === name) return catalog
            if (create && existing !== undefined) {
              return yield* new C.CatalogError({ reason: "conflict" })
            }
            const now = DateTime.toEpochMillis(yield* DateTime.now)
            return {
              ...catalog,
              tags:
                existing === undefined
                  ? [...catalog.tags, { id: input.id, name, createdAt: now }]
                  : catalog.tags.map((tag) =>
                      tag.id === input.id ? { ...tag, name } : tag,
                    ),
            }
          }),
        )
      return Catalog.of({
        get: Effect.fn("Catalog.get")(function* (input) {
          yield* parse(C.Get, input)
          return (yield* read).catalog
        }, locked),
        query: Effect.fn("Catalog.query")(function* (input) {
          const parsed = yield* parse(C.Query, input)
          const { catalog, entries } = yield* read
          if (parsed.projectId !== undefined)
            yield* requireProject(catalog, parsed.projectId)
          if (
            parsed.tagIds?.some(
              (id) => !catalog.tags.some((tag) => tag.id === id),
            )
          ) {
            return yield* new C.CatalogError({ reason: "not_found" })
          }
          return Graph.query(catalog, entries, parsed)
        }, locked),
        neighborhood: Effect.fn("Catalog.neighborhood")(function* (input) {
          const parsed = yield* parse(C.NeighborhoodInput, input)
          const { catalog, entries } = yield* read
          yield* requireEntity(entries, parsed.root)
          return Graph.neighborhood(catalog, entries, parsed)
        }, locked),
        createProject: mutate(
          "createProject",
          C.CreateProject,
          Effect.fnUntraced(function* (input, catalog) {
            const existing = catalog.projects.find(
              (entry) => entry.id === input.id,
            )
            if (existing !== undefined) {
              if (
                existing.name === input.name &&
                existing.description === input.description
              )
                return catalog
              return yield* new C.CatalogError({ reason: "conflict" })
            }
            const now = DateTime.toEpochMillis(yield* DateTime.now)
            const project: C.Project = {
              id: input.id,
              name: input.name,
              description: input.description,
              state: "active",
              createdAt: now,
              updatedAt: now,
            }
            return { ...catalog, projects: [...catalog.projects, project] }
          }),
        ),
        editProject: mutate(
          "editProject",
          C.CreateProject,
          Effect.fnUntraced(function* (input, catalog) {
            const project = yield* requireProject(catalog, input.id)
            if (
              project.name === input.name &&
              project.description === input.description
            )
              return catalog
            const now = DateTime.toEpochMillis(yield* DateTime.now)
            return {
              ...catalog,
              projects: catalog.projects.map((entry) =>
                entry.id === input.id
                  ? {
                      ...entry,
                      name: input.name,
                      description: input.description,
                      updatedAt: Math.max(now, entry.updatedAt),
                    }
                  : entry,
              ),
            }
          }),
        ),
        archiveProject: setState("archived"),
        restoreProject: setState("active"),
        createTag: tagChange(true),
        renameTag: tagChange(false),
        attachProject: projectAssociation(true),
        detachProject: projectAssociation(false),
        attachTag: tagAssociation(true),
        detachTag: tagAssociation(false),
        attachRelationship: relationshipAssociation(true),
        detachRelationship: relationshipAssociation(false),
        mapLegacyProject: legacyAssociation(true),
        unmapLegacyProject: legacyAssociation(false),
      })
    }),
  )
}
