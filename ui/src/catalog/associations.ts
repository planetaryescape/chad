import { Entity, Operation, entityKey, sameEntity } from "#domain/catalog"
import { Option, Schema } from "effect"
import { Def, EdgeDraft, Message, Model } from "./panel-state.ts"

export const Associations = Def.fragment(
  (h, model: typeof Model.Type, disabled: boolean) => {
    const snapshot = model.snapshot
    const root = model.root
    if (snapshot === null || root === null) return null
    const expectedRevision = snapshot.revision
    const button = (text: string, operation: Operation) =>
      h.button
        .attr("type", "button")
        .disabled(disabled)
        .on("click", Message.RequestedMutation({ operation }))
        .children(text)
    const tags = snapshot.tagAssignments.filter((assignment) =>
      sameEntity(assignment.entity, root),
    )
    const memberships = snapshot.memberships.filter((membership) =>
      sameEntity(membership.entity, root),
    )
    const draft = model.edgeDraft
    const target = { kind: draft.targetKind, id: draft.targetId.trim() }
    let invalidEdge = target.id === "" || sameEntity(root, target)
    if (draft.kind === "implements")
      invalidEdge ||= root.kind !== "task" || target.kind !== "note"
    if (draft.kind === "depends_on")
      invalidEdge ||= root.kind !== "task" || target.kind !== "task"
    return h.div.class("catalog-associations").children(
      h.h3.children("Explicit associations"),
      h.ul.children(
        memberships.map(({ projectId, entity }) =>
          h.li.key(projectId).children(
            snapshot.projects.find((project) => project.id === projectId)
              ?.name ?? projectId,
            " ",
            button(
              `Remove membership ${projectId}`,
              Operation["project-detach"]({
                expectedRevision,
                projectId,
                entity,
              }),
            ),
          ),
        ),
        tags.map(({ tagId, entity }) =>
          h.li
            .key(`tag:${tagId}`)
            .children(
              `#${snapshot.tags.find((tag) => tag.id === tagId)?.name ?? tagId} `,
              button(
                `Remove tag ${tagId}`,
                Operation["tag-detach"]({ expectedRevision, tagId, entity }),
              ),
            ),
        ),
      ),
      root.kind !== "project" &&
        h.form
          .attr("aria-label", "Add membership")
          .on("submit", Message.AttachedProject())
          .children(
            h.label.children(
              h.span.children("Membership project"),
              h.select
                .attr("aria-label", "Membership project")
                .value(model.associationProject)
                .disabled(disabled)
                .on("change", ({ value }) =>
                  Message.UpdatedAssociation({
                    projectId: value,
                    tagId: model.associationTag,
                  }),
                )
                .children(
                  h.option.attr("value", "").children("Choose project"),
                  snapshot.projects.map((project) =>
                    h.option
                      .key(project.id)
                      .attr("value", project.id)
                      .children(project.name),
                  ),
                ),
            ),
            h.button
              .attr("type", "submit")
              .disabled(disabled || model.associationProject === "")
              .children("Add membership"),
          ),
      h.form
        .attr("aria-label", "Assign tag")
        .on("submit", Message.AttachedTag())
        .children(
          h.label.children(
            h.span.children("Assignment tag"),
            h.select
              .attr("aria-label", "Assignment tag")
              .value(model.associationTag)
              .disabled(disabled)
              .on("change", ({ value }) =>
                Message.UpdatedAssociation({
                  projectId: model.associationProject,
                  tagId: value,
                }),
              )
              .children(
                h.option.attr("value", "").children("Choose tag"),
                snapshot.tags.map((tag) =>
                  h.option.key(tag.id).attr("value", tag.id).children(tag.name),
                ),
              ),
          ),
          h.button
            .attr("type", "submit")
            .disabled(disabled || model.associationTag === "")
            .children("Assign tag"),
        ),
      h.form
        .class("catalog-editor")
        .attr("aria-label", "Add relationship")
        .on("submit", Message.AttachedEdge())
        .children(
          h.h3.children("Add outgoing relationship"),
          h.p
            .class("muted")
            .children(
              `From ${entityKey(root)}. relates_to is symmetric; implements is task to note; depends_on is task to task.`,
            ),
          h.label.children(
            h.span.children("Relationship kind"),
            h.select
              .attr("aria-label", "Relationship kind")
              .value(draft.kind)
              .disabled(disabled)
              .on("change", ({ value }) =>
                Message.UpdatedEdge({
                  draft: {
                    ...draft,
                    kind: Option.getOrElse(
                      Schema.decodeUnknownOption(EdgeDraft.fields.kind)(value),
                      () => draft.kind,
                    ),
                  },
                }),
              )
              .children(
                ["relates_to", "implements", "depends_on"].map((kind) =>
                  h.option.key(kind).attr("value", kind).children(kind),
                ),
              ),
          ),
          h.label.children(
            h.span.children("Target kind"),
            h.select
              .attr("aria-label", "Target kind")
              .value(draft.targetKind)
              .disabled(disabled)
              .on("change", ({ value }) =>
                Message.UpdatedEdge({
                  draft: {
                    ...draft,
                    targetKind: Option.getOrElse(
                      Schema.decodeUnknownOption(Entity.fields.kind)(value),
                      () => draft.targetKind,
                    ),
                  },
                }),
              )
              .children(
                ["project", "note", "task"].map((kind) =>
                  h.option.key(kind).attr("value", kind).children(kind),
                ),
              ),
          ),
          h.label.children(
            h.span.children("Target ID"),
            h.input
              .attr("aria-label", "Target ID")
              .attr("maxlength", "128")
              .value(draft.targetId)
              .disabled(disabled)
              .on("input", ({ value }) =>
                Message.UpdatedEdge({ draft: { ...draft, targetId: value } }),
              ),
          ),
          h.button
            .attr("type", "submit")
            .disabled(disabled || invalidEdge)
            .children("Add relationship"),
        ),
    )
  },
)
