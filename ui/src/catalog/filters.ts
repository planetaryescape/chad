import { Filters } from "#domain/catalog"
import { Option, Schema } from "effect"
import { Def, Message, Model } from "./panel-state.ts"

const kindOptions = [
  ["all", "All records"],
  ["project", "Projects"],
  ["note", "Notes"],
  ["task", "Tasks"],
] as const
const stateOptions = [
  ["active", "Active only"],
  ["archived", "Archived only"],
  ["all", "Active and archived"],
] as const

export const FilterForm = Def.fragment(
  (h, model: typeof Model.Type, disabled: boolean) => {
    const filters = model.filters
    const text = (
      label: string,
      value: string,
      change: (value: string) => typeof Message.Type,
    ) =>
      h.label.children(
        h.span.children(label),
        h.input
          .attr("aria-label", label)
          .attr("placeholder", label)
          .value(value)
          .disabled(disabled)
          .on("input", ({ value }) => change(value)),
      )
    return h.form
      .class("catalog-filters")
      .attr("aria-label", "Catalog filters")
      .on("submit", Message.SubmittedFilters())
      .children(
        text("Search catalog", filters.query, (query) =>
          Message.UpdatedFilters({ filters: { ...filters, query } }),
        ),
        h.label.children(
          h.span.children("Project"),
          h.select
            .attr("aria-label", "Structured project")
            .value(filters.projectId)
            .disabled(disabled)
            .on("change", ({ value }) =>
              Message.UpdatedFilters({
                filters: { ...filters, projectId: value },
              }),
            )
            .children(
              h.option.attr("value", "").children("All projects"),
              model.snapshot?.projects.map((project) =>
                h.option
                  .key(project.id)
                  .attr("value", project.id)
                  .children(`${project.name} (${project.state})`),
              ) ?? [],
            ),
        ),
        h.label.children(
          h.span.children("Tag"),
          h.select
            .attr("aria-label", "Tag")
            .value(filters.tagId)
            .disabled(disabled)
            .on("change", ({ value }) =>
              Message.UpdatedFilters({ filters: { ...filters, tagId: value } }),
            )
            .children(
              h.option.attr("value", "").children("All tags"),
              model.snapshot?.tags.map((tag) =>
                h.option.key(tag.id).attr("value", tag.id).children(tag.name),
              ) ?? [],
            ),
        ),
        text("Legacy project label", filters.legacyProject, (legacyProject) =>
          Message.UpdatedFilters({ filters: { ...filters, legacyProject } }),
        ),
        h.label.children(
          h.span.children("Record kind"),
          h.select
            .attr("aria-label", "Record kind")
            .value(filters.kind)
            .disabled(disabled)
            .on("change", ({ value }) =>
              Message.UpdatedFilters({
                filters: {
                  ...filters,
                  kind: Option.getOrElse(
                    Schema.decodeUnknownOption(Filters.fields.kind)(value),
                    () => filters.kind,
                  ),
                },
              }),
            )
            .children(
              kindOptions.map(([kind, text]) =>
                h.option.key(kind).attr("value", kind).children(text),
              ),
            ),
        ),
        h.label.children(
          h.span.children("Catalog state"),
          h.select
            .attr("aria-label", "Catalog state")
            .value(filters.state)
            .disabled(disabled)
            .on("change", ({ value }) =>
              Message.UpdatedFilters({
                filters: {
                  ...filters,
                  state: Option.getOrElse(
                    Schema.decodeUnknownOption(Filters.fields.state)(value),
                    () => filters.state,
                  ),
                },
              }),
            )
            .children(
              stateOptions.map(([state, text]) =>
                h.option.key(state).attr("value", state).children(text),
              ),
            ),
        ),
        h.button
          .attr("type", "submit")
          .attr("aria-label", "Apply catalog filters")
          .class("primary")
          .disabled(disabled)
          .children("Apply"),
        h.button
          .attr("type", "button")
          .disabled(disabled)
          .attr("aria-label", "Reset catalog filters")
          .on("click", Message.ResetFilters())
          .children("Reset"),
      )
  },
)
