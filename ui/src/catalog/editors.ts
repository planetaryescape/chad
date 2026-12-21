import { Def, Message, Model } from "./panel-state.ts"
import { projectNeedsReview } from "./project-draft.ts"

export const ProjectEditor = Def.fragment(
  (h, model: typeof Model.Type, disabled: boolean) => {
    const draft = model.projectDraft
    if (draft === null) return null
    const needsReview = projectNeedsReview(model)
    const current = model.snapshot?.projects.find(
      (project) => project.id === draft.id,
    )
    return h.form
      .class("catalog-editor")
      .attr("aria-label", "Project editor")
      .on("submit", Message.SubmittedProject())
      .children(
        h.h2.children(draft.editing ? "Edit project" : "Create project"),
        needsReview &&
          h.div
            .class("warning")
            .attr("role", "alert")
            .children(
              h.p.children(
                "This saved project changed or is missing. Your draft is preserved; saving is blocked.",
              ),
              current !== undefined &&
                h.div.children(
                  h.p.children(
                    `Current saved name: ${current.name} (${current.state})`,
                  ),
                  h.p.class("catalog-excerpt").children(current.description),
                  h.button
                    .attr("type", "button")
                    .disabled(disabled)
                    .on("click", Message.ReconciledProject())
                    .children("Discard draft & load saved project"),
                ),
            ),
        h.label.children(
          h.span.children("Project ID"),
          h.input
            .attr("aria-label", "Project ID")
            .attr("required", "")
            .attr("maxlength", "128")
            .value(draft.id)
            .disabled(disabled || draft.editing)
            .on("input", ({ value }) =>
              Message.UpdatedProject({ draft: { ...draft, id: value } }),
            ),
        ),
        h.label.children(
          h.span.children("Project name"),
          h.input
            .attr("aria-label", "Project name")
            .attr("required", "")
            .attr("maxlength", "300")
            .value(draft.name)
            .disabled(disabled)
            .on("input", ({ value }) =>
              Message.UpdatedProject({ draft: { ...draft, name: value } }),
            ),
        ),
        h.label.children(
          h.span.children("Project description"),
          h.textarea
            .attr("aria-label", "Project description")
            .attr("rows", "4")
            .attr("maxlength", "16000")
            .value(draft.description)
            .disabled(disabled)
            .on("input", ({ value }) =>
              Message.UpdatedProject({
                draft: { ...draft, description: value },
              }),
            ),
        ),
        h.div.class("actions").children(
          h.button
            .attr("type", "submit")
            .disabled(
              disabled ||
                needsReview ||
                draft.id.trim() === "" ||
                draft.name.trim() === "",
            )
            .children(
              draft.editing ? "Save project changes" : "Create project",
            ),
          h.button
            .attr("type", "button")
            .disabled(model.saving)
            .on("click", Message.ClosedProject())
            .children("Discard project draft"),
        ),
      )
  },
)

export const TagEditor = Def.fragment(
  (h, model: typeof Model.Type, disabled: boolean) =>
    h.form
      .class("catalog-editor")
      .attr("aria-label", "Create tag")
      .on("submit", Message.SubmittedTag())
      .children(
        h.h2.children("Tags"),
        h.p
          .class("muted")
          .children(
            "Tags are shared labels for projects, notes and tasks. Create one here, then assign it from a selected record.",
          ),
        h.p
          .class("tag-list")
          .children(
            model.snapshot === null || model.snapshot.tags.length === 0
              ? "No tags yet."
              : model.snapshot.tags.map((tag) =>
                  h.span.key(tag.id).children(`#${tag.name}`),
                ),
          ),
        h.label.children(
          h.span.children("Tag ID"),
          h.input
            .attr("aria-label", "Tag ID")
            .attr("required", "")
            .attr("maxlength", "128")
            .value(model.tagDraft.id)
            .disabled(disabled)
            .on("input", ({ value }) =>
              Message.UpdatedTag({ draft: { ...model.tagDraft, id: value } }),
            ),
        ),
        h.label.children(
          h.span.children("Tag name"),
          h.input
            .attr("aria-label", "Tag name")
            .attr("required", "")
            .attr("maxlength", "80")
            .value(model.tagDraft.name)
            .disabled(disabled)
            .on("input", ({ value }) =>
              Message.UpdatedTag({ draft: { ...model.tagDraft, name: value } }),
            ),
        ),
        h.button
          .attr("type", "submit")
          .disabled(
            disabled ||
              model.tagDraft.id.trim() === "" ||
              model.tagDraft.name.trim() === "",
          )
          .children("Create tag"),
      ),
)
