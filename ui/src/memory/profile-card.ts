import type { MentalModel } from "#domain/memory"
import type { Html } from "@effect/ui/html"
import { CompactDate } from "../components/timestamp.ts"
import { MarkdownBody } from "../notes/markdown.ts"

const renderRefreshedDate = <M>(h: Html.H<M>, iso: string | null) => {
  if (iso === null || iso.trim() === "") {
    return h.span.children("Not refreshed yet")
  }
  const parsed = Date.parse(iso)
  if (Number.isNaN(parsed)) {
    return h.time.attr("datetime", iso).children(iso)
  }
  return h.span.children("Refreshed ", CompactDate(h, parsed))
}

const isPrimaryProfile = (model: MentalModel) =>
  model.name.trim().toLowerCase() === "user profile" ||
  model.id.trim().toLowerCase().includes("profile")

const renderModelMeta = <M>(h: Html.H<M>, model: MentalModel) =>
  h.span
    .class("memory-profile-meta")
    .children(
      renderRefreshedDate(h, model.lastRefreshedAt),
      " · ",
      `${model.cites.length} ${model.cites.length === 1 ? "citation" : "citations"}`,
      model.lastError !== null &&
        h.span.class("memory-model-error-pill").children("Refresh error"),
    )

const renderModelBody = <M>(
  h: Html.H<M>,
  model: MentalModel,
  onPickEntity?: (entity: string) => M,
) =>
  h.div
    .class("memory-profile-body")
    .children(
      h.div
        .class("memory-profile-submeta")
        .children(
          model.question !== "" &&
            h.p.class("muted memory-profile-question").children(model.question),
          model.entity !== null &&
            onPickEntity !== undefined &&
            h.button
              .attr("type", "button")
              .class("memory-entity-pill")
              .on("click", onPickEntity(model.entity))
              .children(`Entity: ${model.entity}`),
        ),
      model.lastError !== null &&
        h.p
          .class("warning memory-model-error")
          .attr("role", "alert")
          .children(model.lastError),
      model.answer !== null && model.answer.trim() !== ""
        ? MarkdownBody(h, model.answer)
        : h.p.class("empty").children("No synthesized answer recorded yet."),
    )

export const ProfileCard = <M>(
  h: Html.H<M>,
  options: {
    readonly models: ReadonlyArray<MentalModel>
    readonly open: boolean
    readonly expandedModels: ReadonlyArray<string>
    readonly onToggleProfile: M
    readonly onToggleSecondary: (id: string) => M
    readonly onPickEntity: (entity: string) => M
  },
) => {
  if (options.models.length === 0) return null
  const primary =
    options.models.find(isPrimaryProfile) ?? options.models[0] ?? null
  if (primary === null) return null
  const secondary = options.models.filter((model) => model.id !== primary.id)

  return h.section
    .class("memory-models")
    .attr("aria-label", "Mental models")
    .children(
      h.article
        .class("memory-profile-card")
        .attr("aria-label", primary.name)
        .children(
          h.button
            .attr("type", "button")
            .class("memory-profile-toggle")
            .attr("aria-expanded", String(options.open))
            .on("click", options.onToggleProfile)
            .children(
              h.span
                .class("memory-profile-title-group")
                .children(
                  h.h2.children(primary.name),
                  renderModelMeta(h, primary),
                ),
              h.span
                .class(
                  options.open
                    ? "memory-profile-chevron is-open"
                    : "memory-profile-chevron",
                )
                .attr("aria-hidden", "true")
                .children("▾"),
            ),
          options.open && renderModelBody(h, primary, options.onPickEntity),
        ),
      secondary.length > 0 &&
        h.div
          .class("memory-secondary-models")
          .attr("aria-label", "Additional mental models")
          .children(
            secondary.map((model) => {
              const expanded = options.expandedModels.includes(model.id)
              return h.article
                .key(model.id)
                .class("memory-profile-card is-secondary")
                .children(
                  h.button
                    .attr("type", "button")
                    .class("memory-profile-toggle")
                    .attr("aria-expanded", String(expanded))
                    .on("click", options.onToggleSecondary(model.id))
                    .children(
                      h.span
                        .class("memory-profile-title-group")
                        .children(
                          h.h3.children(model.name),
                          model.entity !== null &&
                            h.span
                              .class("memory-entity-tag")
                              .children(model.entity),
                          renderModelMeta(h, model),
                        ),
                      h.span
                        .class(
                          expanded
                            ? "memory-profile-chevron is-open"
                            : "memory-profile-chevron",
                        )
                        .attr("aria-hidden", "true")
                        .children("▾"),
                    ),
                  expanded && renderModelBody(h, model, options.onPickEntity),
                )
            }),
          ),
    )
}
