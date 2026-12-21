import { entityKey, failureText } from "#domain/catalog"
import { plainExcerpt } from "../components/plain-excerpt.ts"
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
      h.div.class("catalog-index").children(
        h.div.class("catalog-head").children(
          h.p
            .class("catalog-intro")
            .children(
              "One index of your projects, notes and tasks. Select a record to see what it is connected to and to link it to projects, tags or other records. Nothing here starts work.",
            ),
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
        ),
        FilterForm(h, model, model.loading || model.saving),
        model.filterError !== "" &&
          h.p
            .class("warning")
            .attr("role", "alert")
            .children(model.filterError),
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
        (model.loading || (model.snapshot === null && !model.readFailed)) &&
          h.p.attr("role", "status").children("Loading catalog…"),
        model.saving && h.p.attr("role", "status").children("Saving catalog…"),
        (model.blocked || model.readFailed) &&
          model.page !== null &&
          h.p.class("warning").children("The records below may be stale."),
        model.page !== null &&
          h.div.class("catalog-results").children(
            h.p
              .attr("role", "status")
              .children(
                model.page.next === null
                  ? `${model.page.nodes.length} records`
                  : `${model.page.nodes.length} records on this page`,
              ),
            model.page.nodes.length === 0 &&
              h.p.class("empty").children("No records match these filters."),
            model.page.nodes.map((node) => {
              const key = entityKey(node.entity)
              const names = (
                ids: ReadonlyArray<string>,
                list: ReadonlyArray<{
                  readonly id: string
                  readonly name: string
                }>,
              ) =>
                ids.map((id) => list.find((item) => item.id === id)?.name ?? id)
              const labels = [
                ...names(node.projectIds, model.snapshot?.projects ?? []),
                ...names(node.tagIds, model.snapshot?.tags ?? []),
                ...(node.legacyProject === null ? [] : [node.legacyProject]),
              ].filter(
                (label, index, all) =>
                  all.findIndex(
                    (other) => other.toLowerCase() === label.toLowerCase(),
                  ) === index,
              )
              return h.article
                .key(key)
                .class(
                  model.root !== null && entityKey(model.root) === key
                    ? `catalog-record kind-${node.entity.kind} is-open`
                    : `catalog-record kind-${node.entity.kind}`,
                )
                .children(
                  h.h3.children(node.title),
                  h.p.class("catalog-meta").children(
                    h.span.class("catalog-kind").children(node.entity.kind),
                    node.state !== "active" && h.span.children(node.state),
                    labels.map((label) => h.span.children(label)),
                  ),
                  h.p
                    .class("catalog-excerpt")
                    .children(plainExcerpt(node.excerpt)),
                  h.button
                    .attr("type", "button")
                    .class("record-open")
                    .disabled(disabled)
                    .attr("aria-label", `Inspect ${key}`)
                    .on("click", Message.Selected({ entity: node.entity })),
                )
            }),
            h.div.class("actions").children(
              h.button
                .attr("type", "button")
                .disabled(disabled || model.after === null)
                .attr("aria-label", "First catalog page")
                .on("click", Message.ClickedFirst())
                .children("First"),
              h.button
                .attr("type", "button")
                .disabled(disabled || model.page.next === null)
                .attr("aria-label", "Next catalog page")
                .on("click", Message.ClickedNext())
                .children("Next"),
            ),
          ),
      ),
      h.div
        .class("catalog-sheet")
        .children(
          ProjectEditor(h, model, disabled),
          model.root === null &&
            model.projectDraft === null &&
            h.section
              .class("catalog-guide")
              .attr("aria-label", "Selection")
              .children(
                h.h2.children("No record selected"),
                h.p.children(
                  "Select a project, note or task to see its connected records, project memberships, tags and relationships.",
                ),
              ),
          NeighborhoodView(h, model, disabled),
          TagEditor(h, model, disabled),
        ),
    )
})
