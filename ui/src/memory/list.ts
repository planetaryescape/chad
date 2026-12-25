import {
  memoryKindLabel,
  memoryStatusLabel,
  type MemoryAction,
  type MemoryItem,
  type PendingMemoryCommand,
} from "#domain/memory"
import type { Html } from "@effect/ui/html"
import { CompactDate } from "../components/timestamp.ts"
import { AppRoute } from "../routes.ts"
import type { ConfirmableAction, PendingConfirmation } from "./panel-state.ts"

const renderObservedDate = <M>(h: Html.H<M>, iso: string) => {
  const parsed = Date.parse(iso)
  if (Number.isNaN(parsed)) {
    return h.time.attr("datetime", iso).children(iso)
  }
  return CompactDate(h, parsed)
}

const kindBadgeClass = (kind: MemoryItem["kind"]) =>
  `memory-kind-pill is-${kind}`

const statusBadgeClass = (status: MemoryItem["status"]) =>
  `memory-status-badge is-${status}`

export const MemoryList = <M>(
  h: Html.H<M>,
  options: {
    readonly items: ReadonlyArray<MemoryItem>
    readonly totalCount: number
    readonly hasFilters: boolean
    readonly activeProject: string
    readonly pendingCommands: ReadonlyArray<PendingMemoryCommand>
    readonly actingId: string | null
    readonly confirming: PendingConfirmation | null
    readonly disabled: boolean
    readonly onProjectClick: (project: string) => M
    readonly onAction: (memoryId: string, action: MemoryAction) => M
    readonly onRequestConfirm: (
      memoryId: string,
      action: ConfirmableAction,
    ) => M
    readonly onConfirmAction: M
    readonly onCancelConfirm: M
  },
) => {
  const pendingTargets = new Set(
    options.pendingCommands
      .map((cmd) => cmd.targetId)
      .filter((id): id is string => id !== null),
  )

  return h.div.class("memory-list").children(
    h.p
      .class("memory-count-bar")
      .attr("role", "status")
      .children(
        options.hasFilters
          ? `${options.items.length} ${options.items.length === 1 ? "memory" : "memories"} matched · ${options.totalCount} total`
          : `${options.items.length} ${options.items.length === 1 ? "memory" : "memories"}`,
      ),
    options.items.length === 0 &&
      h.p
        .class("empty")
        .children(
          options.hasFilters
            ? "No memories match these filters."
            : "No memories recorded yet.",
        ),
    options.items.map((item) => {
      const isKept = item.significance.owner === "kept"
      const isPending =
        pendingTargets.has(item.id) || options.actingId === item.id
      const itemDisabled = options.disabled || isPending
      const confirmingHere =
        options.confirming !== null && options.confirming.memoryId === item.id
          ? options.confirming.action
          : null
      const project = item.project
      const isProjectActive =
        project !== null && options.activeProject === project

      return h.article
        .key(item.id)
        .class(
          item.status === "live"
            ? "memory-row"
            : `memory-row is-${item.status}`,
        )
        .children(
          h.div
            .class("memory-row-head")
            .children(
              h.div
                .class("memory-row-badges")
                .children(
                  h.span
                    .class(kindBadgeClass(item.kind))
                    .children(memoryKindLabel[item.kind]),
                  item.status !== "live" &&
                    h.span
                      .class(statusBadgeClass(item.status))
                      .children(memoryStatusLabel[item.status]),
                  isKept && h.span.class("memory-kept-badge").children("Kept"),
                  isPending &&
                    h.span
                      .class("memory-pending-badge")
                      .attr("role", "status")
                      .children("Pending…"),
                ),
              h.span
                .class("memory-date")
                .children(renderObservedDate(h, item.observedAt)),
            ),
          h.p.class("memory-sentence").children(item.sentence),
          h.div.class("memory-row-footer").children(
            h.div.class("memory-row-links").children(
              project !== null &&
                h.span.class("memory-project-group").children(
                  h.button
                    .attr("type", "button")
                    .class(
                      isProjectActive
                        ? "project is-clickable is-active"
                        : "project is-clickable",
                    )
                    .attr(
                      "title",
                      isProjectActive
                        ? `Clear project filter (${project})`
                        : `Filter memories by ${project}`,
                    )
                    .on("click", options.onProjectClick(project))
                    .children(project),
                  h.span.class("project-cross-links").children(
                    h.a
                      .class("project-cross-link")
                      .attr(
                        "href",
                        AppRoute.print(AppRoute.Tasks({ search: { project } })),
                      )
                      .attr("aria-label", `Tasks for ${project}`)
                      .attr("title", `View ${project} tasks`)
                      .children("Tasks"),
                    h.a
                      .class("project-cross-link")
                      .attr(
                        "href",
                        AppRoute.print(AppRoute.Notes({ search: { project } })),
                      )
                      .attr("aria-label", `Notes for ${project}`)
                      .attr("title", `View ${project} notes`)
                      .children("Notes"),
                  ),
                ),
              item.sourceNoteId !== null &&
                h.a
                  .class("memory-source-note")
                  .attr(
                    "href",
                    AppRoute.print(
                      AppRoute.Notes({ search: { note: item.sourceNoteId } }),
                    ),
                  )
                  .children(
                    `Note: ${item.sourceNoteTitle ?? item.sourceNoteId}`,
                  ),
            ),
            item.status !== "forgetting" &&
              h.div
                .class("memory-row-actions")
                .attr("role", "group")
                .attr("aria-label", `Actions for memory ${item.id}`)
                .children(
                  isKept
                    ? h.button
                        .attr("type", "button")
                        .class("memory-action-btn")
                        .disabled(itemDisabled)
                        .on("click", options.onAction(item.id, "unkeep"))
                        .children("Unkeep")
                    : h.button
                        .attr("type", "button")
                        .class("memory-action-btn")
                        .disabled(itemDisabled)
                        .on("click", options.onAction(item.id, "keep"))
                        .children("Keep"),
                  item.status === "live" &&
                    h.button
                      .attr("type", "button")
                      .class("memory-action-btn")
                      .disabled(itemDisabled)
                      .on("click", options.onAction(item.id, "end"))
                      .children("End"),
                  (item.status === "ended" || item.status === "retracted") &&
                    h.button
                      .attr("type", "button")
                      .class("memory-action-btn")
                      .disabled(itemDisabled)
                      .on("click", options.onAction(item.id, "reopen"))
                      .children("Reopen"),
                  item.status !== "retracted" &&
                    h.button
                      .attr("type", "button")
                      .class("memory-action-btn")
                      .disabled(itemDisabled)
                      .on("click", options.onRequestConfirm(item.id, "retract"))
                      .children("Retract"),
                  h.button
                    .attr("type", "button")
                    .class("memory-action-btn is-danger")
                    .disabled(itemDisabled)
                    .on("click", options.onRequestConfirm(item.id, "forget"))
                    .children("Forget"),
                ),
          ),
          confirmingHere === "retract" &&
            h.div
              .class("memory-inline-confirm")
              .attr("role", "region")
              .attr("aria-label", "Confirm retract memory")
              .children(
                h.p.children(
                  "Retract this memory? It will be hidden from live recall and can be reopened later.",
                ),
                h.div.class("actions").children(
                  h.button
                    .attr("type", "button")
                    .class("primary")
                    .disabled(itemDisabled)
                    .on("click", options.onConfirmAction)
                    .children("Confirm retract"),
                  h.button
                    .attr("type", "button")
                    .disabled(options.actingId === item.id)
                    .on("click", options.onCancelConfirm)
                    .children("Cancel"),
                ),
              ),
          confirmingHere === "forget" &&
            h.div
              .class("memory-inline-confirm is-danger")
              .attr("role", "alertdialog")
              .attr("aria-label", "Confirm permanent erasure")
              .children(
                h.p.children(
                  "Permanently erase this memory? This action cannot be undone and the memory will be purged.",
                ),
                h.div.class("actions").children(
                  h.button
                    .attr("type", "button")
                    .class("btn-danger")
                    .disabled(itemDisabled)
                    .on("click", options.onConfirmAction)
                    .children("Permanently forget"),
                  h.button
                    .attr("type", "button")
                    .disabled(options.actingId === item.id)
                    .on("click", options.onCancelConfirm)
                    .children("Cancel"),
                ),
              ),
        )
    }),
  )
}
