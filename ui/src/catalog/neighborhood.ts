import { Operation, entityKey } from "#domain/catalog"
import { Associations } from "./associations.ts"
import { Def, Message, Model } from "./panel-state.ts"

export const NeighborhoodView = Def.fragment(
  (h, model: typeof Model.Type, disabled: boolean) => {
    const root = model.root
    const neighborhood = model.neighborhood
    const snapshot = model.snapshot
    if (root === null || neighborhood === null || snapshot === null) return null
    const expectedRevision = snapshot.revision
    const title = (entity: typeof root) =>
      neighborhood.nodes.find(
        (node) => entityKey(node.entity) === entityKey(entity),
      )?.title ?? entityKey(entity)
    const project =
      root.kind === "project"
        ? snapshot.projects.find((project) => project.id === root.id)
        : undefined
    return h.section
      .class("catalog-neighborhood")
      .attr("aria-label", "Related neighborhood")
      .children(
        h.h2.children(`Related to ${title(root)}`),
        h.p
          .class("muted")
          .children(
            `One step from ${entityKey(root)}. Shared tags are not edges. Catalog revision ${neighborhood.revision}.`,
          ),
        neighborhood.truncated &&
          h.p
            .class("warning")
            .attr("role", "status")
            .children(
              "Neighborhood limited to 100 records. Some connections are omitted.",
            ),
        project !== undefined &&
          h.div.children(
            h.p.class("catalog-excerpt").children(project.description),
            h.div.class("actions").children(
              h.button
                .attr("type", "button")
                .disabled(disabled || model.projectDraft !== null)
                .on("click", Message.EditProject({ id: project.id }))
                .children("Edit project"),
              h.button
                .attr("type", "button")
                .disabled(disabled)
                .on(
                  "click",
                  Message.RequestedMutation({
                    operation:
                      project.state === "active"
                        ? Operation["project-archive"]({
                            expectedRevision,
                            id: project.id,
                          })
                        : Operation["project-restore"]({
                            expectedRevision,
                            id: project.id,
                          }),
                  }),
                )
                .children(
                  project.state === "active"
                    ? "Archive project"
                    : "Restore project",
                ),
            ),
          ),
        h.h3.children("Connected records"),
        h.ul.children(
          neighborhood.nodes.map((node) =>
            h.li.key(entityKey(node.entity)).children(
              h.button
                .attr("type", "button")
                .disabled(disabled)
                .on("click", Message.Selected({ entity: node.entity }))
                .children(`${node.entity.kind}: ${node.title}`),
              ` (${node.state})`,
            ),
          ),
        ),
        h.h3.children("Project memberships"),
        neighborhood.memberships.length === 0 &&
          h.p.children("No project memberships in this neighborhood."),
        h.ul.children(
          neighborhood.memberships.map((membership) =>
            h.li
              .key(`${membership.projectId}:${entityKey(membership.entity)}`)
              .children(
                `${title(membership.entity)} belongs to ${snapshot.projects.find((project) => project.id === membership.projectId)?.name ?? membership.projectId}`,
                root.kind === "project" &&
                  h.button
                    .attr("type", "button")
                    .disabled(disabled)
                    .on(
                      "click",
                      Message.RequestedMutation({
                        operation: Operation["project-detach"]({
                          expectedRevision,
                          ...membership,
                        }),
                      }),
                    )
                    .children(
                      `Remove membership ${entityKey(membership.entity)}`,
                    ),
              ),
          ),
        ),
        h.h3.children("Typed relationships"),
        neighborhood.relationships.length === 0 &&
          h.p.children("No typed relationships in this neighborhood."),
        h.ul.children(
          neighborhood.relationships.map((edge) =>
            h.li
              .key(`${edge.kind}:${entityKey(edge.from)}:${entityKey(edge.to)}`)
              .children(
                `${title(edge.from)} ${edge.kind} ${title(edge.to)} `,
                h.button
                  .attr("type", "button")
                  .disabled(disabled)
                  .on(
                    "click",
                    Message.RequestedMutation({
                      operation: Operation["relationship-detach"]({
                        expectedRevision,
                        ...edge,
                      }),
                    }),
                  )
                  .children(
                    `Remove ${edge.kind} ${entityKey(edge.from)} to ${entityKey(edge.to)}`,
                  ),
              ),
          ),
        ),
        Associations(h, model, disabled),
      )
  },
)
