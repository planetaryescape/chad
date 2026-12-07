import { entityKey, failureText } from "#domain/catalog"
import { ProjectEditor, TagEditor } from "./editors.ts"
import { FilterForm } from "./filters.ts"
import { NeighborhoodView } from "./neighborhood.ts"
import { Def, Message } from "./panel-state.ts"

export const View = Def.view((h, model) => {
  const disabled =
    model.loading ||
    model.saving ||
    model.blocked ||
    model.readFailed ||
    model.snapshot === null
  return h.section
    .class("catalog-panel")
    .attr("aria-label", "Projects and catalog")
    .children(
      h.p
        .class("muted")
        .children(
          "Browse projects, notes and tasks. Project membership is explicit; legacy labels remain separate. Nothing here starts work.",
        ),
      FilterForm(h, model, model.loading || model.saving),
      model.filterError !== "" &&
        h.p.class("warning").attr("role", "alert").children(model.filterError),
      h.div.class("actions").children(
        h.button
          .attr("type", "button")
          .disabled(disabled || model.projectDraft !== null)
          .on("click", Message.NewProject())
          .children("New project"),
        h.button
          .attr("type", "button")
          .disabled(model.loading || model.saving)
          .on("click", Message.ClickedRefresh())
          .children("Refresh catalog"),
      ),
      model.notice !== "" &&
        h.p.class("notice").attr("role", "status").children(model.notice),
      model.error !== null &&
        h.p
          .class("warning")
          .attr("role", "alert")
          .children(
            failureText[model.error],
            " No request was retried. Changes stay disabled until a successful refresh.",
          ),
      model.loading && h.p.attr("role", "status").children("Loading catalog…"),
      model.saving && h.p.attr("role", "status").children("Saving catalog…"),
      (model.blocked || model.readFailed) &&
        model.page !== null &&
        h.p.class("warning").children("The records below may be stale."),
      ProjectEditor(h, model, disabled),
      model.page !== null &&
        h.div.class("catalog-results").children(
          h.h2.children("Catalog records"),
          h.p
            .attr("role", "status")
            .children(
              `${model.page.nodes.length} records on this page. Catalog revision ${model.page.revision}.`,
            ),
          model.page.nodes.length === 0 &&
            h.p.class("empty").children("No records match these filters."),
          model.page.nodes.map((node) =>
            h.article
              .key(entityKey(node.entity))
              .class("catalog-record")
              .children(
                h.h3.children(node.title),
                h.p
                  .class("muted")
                  .children(`${entityKey(node.entity)} · ${node.state}`),
                node.legacyProject !== null &&
                  h.p
                    .class("muted")
                    .children(`Legacy label: ${node.legacyProject}`),
                h.p.class("catalog-excerpt").children(node.excerpt),
                h.p.children(
                  `Projects: ${node.projectIds.map((id) => model.snapshot?.projects.find((project) => project.id === id)?.name ?? id).join(", ") || "none"}`,
                ),
                h.p.children(
                  `Tags: ${node.tagIds.map((id) => model.snapshot?.tags.find((tag) => tag.id === id)?.name ?? id).join(", ") || "none"}`,
                ),
                h.button
                  .attr("type", "button")
                  .disabled(disabled)
                  .attr("aria-label", `Inspect ${entityKey(node.entity)}`)
                  .on("click", Message.Selected({ entity: node.entity }))
                  .children("Inspect connections"),
              ),
          ),
          h.div.class("actions").children(
            h.button
              .attr("type", "button")
              .disabled(disabled || model.after === null)
              .on("click", Message.ClickedFirst())
              .children("First catalog page"),
            h.button
              .attr("type", "button")
              .disabled(disabled || model.page.next === null)
              .on("click", Message.ClickedNext())
              .children("Next catalog page"),
          ),
        ),
      NeighborhoodView(h, model, disabled),
      TagEditor(h, model, disabled),
    )
})
