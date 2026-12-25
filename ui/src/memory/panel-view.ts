import {
  MemoryKindFilter,
  memoryKindLabel,
  type MemorySnapshot,
  type MemoryStatusFilter,
} from "#domain/memory"
import { Popover } from "@effect/ui-kit"
import { Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
  AppAutocomplete,
  AppSelect,
  AppToggleGroup,
} from "../components/kit.ts"
import { ReadFailureView } from "../components/read-failure.ts"
import { retainedResult } from "../lifecycle/refresh.ts"
import { AppRoute } from "../routes.ts"
import { AddMemoryForm } from "./add-form.ts"
import { MemoryHealthBanner } from "./health-banner.ts"
import { MemoryList } from "./list.ts"
import {
  filterMemories,
  memoryInputState,
  MemoryMessage as Message,
  MemoryModel,
  MemoryPanelDef,
} from "./panel-state.ts"
import { ProfileCard } from "./profile-card.ts"

const kindFilterItems: ReadonlyArray<{
  readonly value: MemoryKindFilter
  readonly label: string
}> = [
  { value: "all", label: "All kinds" },
  { value: "fact", label: "Fact" },
  { value: "event", label: "Event" },
  { value: "state", label: "State" },
  { value: "task", label: "Task" },
  { value: "recurring", label: "Recurring" },
]

const statusTabs = (
  snapshot: MemorySnapshot | null,
): ReadonlyArray<{
  readonly value: MemoryStatusFilter
  readonly label: string
}> => {
  if (snapshot === null) {
    return [
      { value: "live", label: "Live" },
      { value: "ended", label: "Ended" },
      { value: "retracted", label: "Retracted" },
      { value: "superseded", label: "Superseded" },
      { value: "all", label: "All" },
    ]
  }
  const { counts } = snapshot
  const total =
    counts.live +
    counts.ended +
    counts.retracted +
    counts.superseded +
    counts.forgetting
  return [
    { value: "live", label: `Live (${counts.live})` },
    { value: "ended", label: `Ended (${counts.ended})` },
    { value: "retracted", label: `Retracted (${counts.retracted})` },
    { value: "superseded", label: `Superseded (${counts.superseded})` },
    { value: "all", label: `All (${total})` },
  ]
}

const statusFilterLabel = (status: MemoryStatusFilter): string => {
  switch (status) {
    case "live":
      return "Live"
    case "ended":
      return "Ended"
    case "retracted":
      return "Retracted"
    case "superseded":
      return "Superseded"
    case "all":
      return "All"
  }
}

const SnapshotBody = MemoryPanelDef.fragment(
  (
    h,
    snapshot: MemorySnapshot,
    stale: boolean,
    model: typeof MemoryModel.Type,
  ) => {
    const view = memoryInputState(h.props, model)
    const filtered = filterMemories(snapshot, view)
    const hasFilters =
      view.search.trim() !== "" ||
      view.kind !== "all" ||
      view.project.trim() !== "" ||
      view.status !== "live" ||
      view.entity.trim() !== ""
    const writeDisabled = stale || model.submitting || model.actingId !== null

    return h.div.class("memory-content").children(
      MemoryHealthBanner(h, snapshot),
      ProfileCard(h, {
        models: snapshot.models,
        open: model.profileOpen,
        expandedModels: model.expandedModels,
        onToggleProfile: Message.ToggledProfile(),
        onToggleSecondary: (id) => Message.ToggledSecondaryModel({ id }),
        onPickEntity: (entity) => Message.PickedEntity({ entity }),
      }),
      MemoryList(h, {
        items: filtered,
        totalCount: snapshot.memories.length,
        hasFilters,
        activeProject: view.project.trim(),
        pendingCommands: snapshot.pendingCommands,
        actingId: model.actingId,
        confirming: model.confirming,
        disabled: writeDisabled,
        onProjectClick: (project) => Message.ClickedProjectPill({ project }),
        onAction: (memoryId, action) =>
          Message.RequestedAction({ memoryId, action }),
        onRequestConfirm: (memoryId, action) =>
          Message.RequestedConfirmation({ memoryId, action }),
        onConfirmAction: Message.ConfirmedAction(),
        onCancelConfirm: Message.CancelledConfirmation(),
      }),
    )
  },
)

export const MemoryPanelView = MemoryPanelDef.view((h, model) => {
  const view = memoryInputState(h.props, model)
  const trimmedProject = view.project.trim()
  const trimmedEntity = view.entity.trim()
  const trimmedSearch = view.search.trim()
  const currentResult = retainedResult(h.queries.memory, model.retained)
  const snapshot: MemorySnapshot | null = AsyncResult.match(currentResult, {
    onInitial: () => null,
    onSuccess: ({ value }) => value,
    onFailure: ({ previousSuccess }) =>
      Option.match(previousSuccess, {
        onNone: () => null,
        onSome: ({ value }) => value,
      }),
  })
  const ready =
    AsyncResult.isSuccess(h.queries.memory) && !h.queries.memory.waiting

  const projectSet = new Set<string>(snapshot?.knownProjects ?? [])
  if (snapshot !== null) {
    for (const item of snapshot.memories) {
      if (item.project !== null && item.project !== "") {
        projectSet.add(item.project)
      }
    }
  }
  if (trimmedProject !== "") projectSet.add(trimmedProject)
  const knownProjects = [...projectSet].sort((a, b) => a.localeCompare(b))
  const projectItems = [
    { value: "", label: "All projects" },
    ...knownProjects.map((project) => ({ value: project, label: project })),
  ]

  const entitySet = new Set<string>()
  if (snapshot !== null) {
    for (const mentalModel of snapshot.models) {
      if (mentalModel.entity !== null && mentalModel.entity.trim() !== "") {
        entitySet.add(mentalModel.entity.trim())
      }
    }
  }
  if (trimmedEntity !== "") entitySet.add(trimmedEntity)
  const entityItems = [...entitySet]
    .sort((a, b) => a.localeCompare(b))
    .map((entity) => ({ value: entity, label: entity }))

  const activeFilterCount =
    (view.kind !== "all" ? 1 : 0) +
    (trimmedProject !== "" ? 1 : 0) +
    (trimmedEntity !== "" ? 1 : 0)
  const hasFilters =
    trimmedSearch !== "" || activeFilterCount > 0 || view.status !== "live"

  return h.section
    .class("memory-panel")
    .attr("aria-label", "Asphodel memory")
    .children(
      h.div.class("memory-toolbar").children(
        h.form
          .class("memory-filters")
          .attr("aria-label", "Memory filters")
          .on("submit", Message.SubmittedFilters())
          .children(
            h.label.class("search search-field").children(
              h.span.class("icon-search").attr("aria-hidden", "true"),
              h.input
                .attr("type", "search")
                .attr("aria-label", "Search memories")
                .attr("placeholder", "Search memories…")
                .attr("maxlength", "200")
                .value(view.search)
                .on("input", ({ value }) =>
                  Message.UpdatedSearch({ search: value }),
                ),
            ),
            Popover(h, {
              key: "memory-filters-popover",
              props: {
                open: model.filtersOpen,
                side: "bottom",
                align: "start",
                sideOffset: 6,
              },
              onEmit: {
                RequestedOpen: () => Message.OpenedFilters(),
                RequestedClose: () => Message.ClosedFilters(),
                Settled: () => undefined,
              },
              view: (popover) =>
                h.div.class("toolbar-popover").children(
                  popover
                    .trigger({
                      element: h.button
                        .class(
                          activeFilterCount > 0
                            ? "btn-ghost has-active"
                            : "btn-ghost",
                        )
                        .attr(
                          "aria-label",
                          activeFilterCount > 0
                            ? `Filter (${activeFilterCount} active)`
                            : "Filter",
                        ),
                    })
                    .children(
                      h.span.class("icon-filter").attr("aria-hidden", "true"),
                      h.span.class("memory-filter-label").children("Filter"),
                      activeFilterCount > 0 &&
                        h.span
                          .class("memory-filter-badge")
                          .children(String(activeFilterCount)),
                    ),
                  popover
                    .portal(h.dialog.class("kit-popover-portal"))
                    ?.children(
                      popover
                        .positioner(h.div.class("kit-popover-positioner"))
                        .children(
                          popover
                            .popup(h.div.class("kit-popover-popup memory-menu"))
                            .children(
                              h.div
                                .class("memory-menu-header")
                                .children(
                                  popover
                                    .title(h.h3.class("memory-menu-title"))
                                    .children("Filter memories"),
                                  activeFilterCount > 0 &&
                                    h.button
                                      .attr("type", "button")
                                      .class("memory-menu-reset")
                                      .on(
                                        "click",
                                        Message.ClickedClearFilters(),
                                      )
                                      .children("Reset"),
                                ),
                              h.div.class("memory-menu-field").children(
                                h.span
                                  .class("memory-menu-label")
                                  .children("Kind"),
                                AppSelect(h, {
                                  key: "memory-kind-filter",
                                  props: {
                                    value: view.kind,
                                    items: kindFilterItems,
                                    ariaLabel: "Filter memories by kind",
                                  },
                                  onEmit: {
                                    Picked: ({ value }) =>
                                      Message.PickedKind({
                                        kind: Option.getOrElse(
                                          Schema.decodeUnknownOption(
                                            MemoryKindFilter,
                                          )(value),
                                          () => "all",
                                        ),
                                      }),
                                  },
                                }),
                              ),
                              h.div.class("memory-menu-field").children(
                                h.span
                                  .class("memory-menu-label")
                                  .children("Project"),
                                AppSelect(h, {
                                  key: "memory-project-filter",
                                  props: {
                                    value: trimmedProject,
                                    items: projectItems,
                                    ariaLabel: "Filter memories by project",
                                  },
                                  onEmit: {
                                    Picked: ({ value }) =>
                                      Message.PickedProject({ project: value }),
                                  },
                                }),
                              ),
                              h.div.class("memory-menu-field").children(
                                h.span
                                  .class("memory-menu-label")
                                  .children("Entity"),
                                AppAutocomplete(h, {
                                  key: "memory-entity-filter",
                                  props: {
                                    ariaLabel: "Filter memories by entity",
                                    placeholder: "Any entity",
                                    emptyText: "No matching model entity",
                                    maxLength: 128,
                                    value: view.entity,
                                    items: entityItems,
                                  },
                                  onEmit: {
                                    Updated: ({ value, picked }) =>
                                      picked
                                        ? Message.PickedEntity({
                                            entity: value,
                                          })
                                        : Message.UpdatedEntity({
                                            entity: value,
                                          }),
                                  },
                                }),
                              ),
                            ),
                        ),
                    ),
                ),
            }),
          ),
        h.div.class("actions").children(
          h.button
            .attr("type", "button")
            .class("primary add-memory-btn")
            .disabled(!ready || model.submitting)
            .on("click", Message.OpenedAddForm())
            .children("Add memory"),
          h.button
            .attr("type", "button")
            .class("btn-ghost btn-icon memory-refresh-btn")
            .attr("title", "Refresh memory")
            .disabled(h.queries.memory.waiting || model.submitting)
            .on("click", Message.ClickedRefresh())
            .children(
              h.span.class("icon-refresh").attr("aria-hidden", "true"),
              h.span.class("btn-icon-label").children("Refresh memory"),
            ),
        ),
      ),
      h.div.class("underline-tabs-bar memory-status-bar").children(
        AppToggleGroup<typeof Message.Type, MemoryStatusFilter>(h, {
          key: "memory-status",
          className: "underline-tabs",
          value: view.status,
          ariaLabel: "Memory status",
          items: statusTabs(snapshot),
          onChange: (status) => Message.PickedStatus({ status }),
        }),
      ),
      hasFilters &&
        h.div
          .class("memory-active-filters")
          .attr("aria-label", "Active memory filters")
          .children(
            trimmedProject !== "" &&
              h.span.class("memory-active-project-group").children(
                h.button
                  .attr("type", "button")
                  .class("filter-chip")
                  .on("click", Message.PickedProject({ project: "" }))
                  .children(`Project: ${trimmedProject}`, h.span.children("×")),
                h.span.class("project-cross-links").children(
                  h.a
                    .class("project-cross-link")
                    .attr(
                      "href",
                      AppRoute.print(
                        AppRoute.Tasks({ search: { project: trimmedProject } }),
                      ),
                    )
                    .attr("aria-label", `Tasks for ${trimmedProject}`)
                    .children("Tasks"),
                  h.a
                    .class("project-cross-link")
                    .attr(
                      "href",
                      AppRoute.print(
                        AppRoute.Notes({ search: { project: trimmedProject } }),
                      ),
                    )
                    .attr("aria-label", `Notes for ${trimmedProject}`)
                    .children("Notes"),
                ),
              ),
            view.kind !== "all" &&
              h.button
                .attr("type", "button")
                .class("filter-chip")
                .on("click", Message.PickedKind({ kind: "all" }))
                .children(
                  `Kind: ${memoryKindLabel[view.kind]}`,
                  h.span.children("×"),
                ),
            trimmedEntity !== "" &&
              h.button
                .attr("type", "button")
                .class("filter-chip")
                .on("click", Message.PickedEntity({ entity: "" }))
                .children(`Entity: ${trimmedEntity}`, h.span.children("×")),
            view.status !== "live" &&
              h.button
                .attr("type", "button")
                .class("filter-chip")
                .on("click", Message.PickedStatus({ status: "live" }))
                .children(
                  `Status: ${statusFilterLabel(view.status)}`,
                  h.span.children("×"),
                ),
            trimmedSearch !== "" &&
              h.button
                .attr("type", "button")
                .class("filter-chip")
                .on("click", Message.UpdatedSearch({ search: "" }))
                .children(`Search: ${trimmedSearch}`, h.span.children("×")),
            h.button
              .attr("type", "button")
              .class("clear-filters")
              .on("click", Message.ClickedClearFilters())
              .children("Clear"),
          ),
      model.notice !== "" &&
        h.p.class("notice").attr("role", "status").children(model.notice),
      model.error !== null &&
        h.p.class("warning").attr("role", "alert").children(model.error),
      model.addOpen &&
        AddMemoryForm(h, {
          text: model.addText,
          project: model.addProject,
          date: model.addDate,
          knownProjects,
          submitting: model.submitting,
          onText: (text) => Message.UpdatedAddText({ text }),
          onProject: (project) => Message.UpdatedAddProject({ project }),
          onDate: (date) => Message.UpdatedAddDate({ date }),
          onSubmit: Message.SubmittedAddForm(),
          onClose: Message.ClosedAddForm(),
        }),
      AsyncResult.match(currentResult, {
        onInitial: () =>
          h.p.attr("role", "status").children("Reading Asphodel memory…"),
        onFailure: ({ cause, previousSuccess }) =>
          h.div.class("memory-content").children(
            ReadFailureView(
              h,
              cause,
              Option.isSome(previousSuccess),
              "Asphodel Memory is not configured on this server.",
            ),
            Option.match(previousSuccess, {
              onNone: () => null,
              onSome: ({ value }) => SnapshotBody(h, value, true, model),
            }),
          ),
        onSuccess: ({ value }) => SnapshotBody(h, value, false, model),
      }),
    )
})
