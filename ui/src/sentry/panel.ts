import { SentryPage } from "#domain/sentry"
import { ReadFailure } from "#domain/projection"
import { ListSentry } from "#queries/list-sentry"
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Popover } from "@effect/ui-kit"
import { Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AppSelect, AppToggleGroup } from "../components/kit.ts"
import { ReadFailureView } from "../components/read-failure.ts"
import { SentryAlerts } from "./alerts.ts"
import { RefreshProps, retainedResult } from "../lifecycle/refresh.ts"

const LevelFilter = Schema.Literals(["all", "error", "warning", "info"])
type LevelFilter = typeof LevelFilter.Type

const levelItems: ReadonlyArray<{
  readonly value: LevelFilter
  readonly label: string
}> = [
  { value: "all", label: "All" },
  { value: "error", label: "Error" },
  { value: "warning", label: "Warning" },
  { value: "info", label: "Info" },
]

const SentryPanelMessage = UiSchema.TaggedEnum({
  ClickedRefresh: {},
  ClickedNext: {},
  ClickedPrevious: {},
  ChangedSentry: {},
  PickedLevel: { level: LevelFilter },
  PickedProject: { project: Schema.String },
  PickedEnvironment: { environment: Schema.String },
  OpenedFilters: {},
  ClosedFilters: {},
  ClickedClearFilters: {},
  ToggledEvidence: { deliveryId: Schema.String },
})

const RefreshSentry = Command.make("RefreshSentry", { args: {} }, () =>
  ListSentry.invalidate().pipe(Effect.as(Component.noop)),
)

const SentryPanelDef = Html.component({
  name: "SentryPanel",
  props: RefreshProps,
  model: Schema.Struct({
    retained: AsyncResult.Schema({ success: SentryPage, error: ReadFailure }),
    after: Schema.NullOr(Schema.String),
    history: Schema.Array(Schema.NullOr(Schema.String)),
    level: LevelFilter,
    project: Schema.String,
    environment: Schema.String,
    filtersOpen: Schema.Boolean,
    expanded: Schema.Array(Schema.String),
  }),
  message: SentryPanelMessage,
  queries: {
    sentry: {
      query: ListSentry,
      args: ({ model, props }) =>
        props.active !== false ? { after: model.after } : undefined,
      onChange: () => SentryPanelMessage.ChangedSentry(),
    },
  },
})

const matchesLevel = (
  level: SentryPage["alerts"][number]["level"],
  filter: LevelFilter,
) => {
  if (filter === "all") return true
  if (filter === "error") return level === "error" || level === "fatal"
  if (filter === "info") return level === "info" || level === "debug"
  return level === filter
}

const PageBody = SentryPanelDef.fragment(
  (
    h,
    page: SentryPage,
    model: {
      readonly level: LevelFilter
      readonly project: string
      readonly environment: string
      readonly expanded: ReadonlyArray<string>
    },
    canGoBack: boolean,
    stale: boolean,
  ) => {
    const filtered = page.alerts.filter(
      (alert) =>
        matchesLevel(alert.level, model.level) &&
        (model.project === "" || alert.project === model.project) &&
        (model.environment === "" || alert.environment === model.environment),
    )
    const hasFilters =
      model.level !== "all" || model.project !== "" || model.environment !== ""
    const showPagination = canGoBack || page.next !== null
    return h.div.class("projection-content").children(
      SentryAlerts(h, {
        alerts: filtered,
        hasFilters,
        activeProject: model.project,
        activeEnvironment: model.environment,
        activeLevel: model.level,
        expanded: model.expanded,
        onProjectClick: (project) =>
          SentryPanelMessage.PickedProject({
            project: model.project === project ? "" : project,
          }),
        onEnvironmentClick: (environment) =>
          SentryPanelMessage.PickedEnvironment({
            environment: model.environment === environment ? "" : environment,
          }),
        onLevelClick: (level) => {
          const decoded = Option.getOrElse(
            Schema.decodeUnknownOption(LevelFilter)(level),
            () => "all" as const,
          )
          return SentryPanelMessage.PickedLevel({
            level: model.level === decoded ? "all" : decoded,
          })
        },
        onToggleEvidence: (deliveryId) =>
          SentryPanelMessage.ToggledEvidence({ deliveryId }),
      }),
      showPagination &&
        h.div.class("pagination").children(
          h.button
            .attr("type", "button")
            .disabled(stale || h.queries.sentry.waiting || !canGoBack)
            .on("click", SentryPanelMessage.ClickedPrevious())
            .children("Previous alerts"),
          h.button
            .attr("type", "button")
            .disabled(stale || h.queries.sentry.waiting || page.next === null)
            .on("click", SentryPanelMessage.ClickedNext())
            .children("Next alerts"),
        ),
    )
  },
)

export const SentryPanelNoDeps = SentryPanelDef.make({
  init: () => ({
    after: null,
    history: [],
    retained: AsyncResult.initial(),
    level: "all",
    project: "",
    environment: "",
    filtersOpen: false,
    expanded: [],
  }),
  update: {
    ChangedSentry: ($) =>
      $.evolve({
        retained: retainedResult($.queries.sentry, $.model.retained),
      }),
    ClickedRefresh: ($) =>
      $.queries.sentry.waiting ? $.model : $.run(RefreshSentry.make({})),
    ClickedNext: ($) => {
      if ($.queries.sentry.waiting || !AsyncResult.isSuccess($.queries.sentry))
        return $.model
      const next = $.queries.sentry.value.next
      if (next === null) return $.model
      return $.evolve({
        after: next,
        history: [...$.model.history, $.model.after],
        expanded: [],
      })
    },
    ClickedPrevious: ($) => {
      if (
        $.queries.sentry.waiting ||
        !AsyncResult.isSuccess($.queries.sentry) ||
        $.model.history.length === 0
      )
        return $.model
      return $.evolve({
        after: $.model.history.at(-1) ?? null,
        history: $.model.history.slice(0, -1),
        expanded: [],
      })
    },
    PickedLevel: ($, { level }) => $.evolve({ level }),
    PickedProject: ($, { project }) => $.evolve({ project }),
    PickedEnvironment: ($, { environment }) => $.evolve({ environment }),
    OpenedFilters: ($) => $.evolve({ filtersOpen: true }),
    ClosedFilters: ($) => $.evolve({ filtersOpen: false }),
    ClickedClearFilters: ($) =>
      $.evolve({ level: "all", project: "", environment: "" }),
    ToggledEvidence: ($, { deliveryId }) =>
      $.evolve({
        expanded: $.model.expanded.includes(deliveryId)
          ? $.model.expanded.filter((id) => id !== deliveryId)
          : [...$.model.expanded, deliveryId],
      }),
  },
  view: (h, model) => {
    const result = retainedResult(h.queries.sentry, model.retained)
    const alerts = AsyncResult.isSuccess(result) ? result.value.alerts : []
    const projects = [
      ...new Set([
        ...alerts.map((alert) => alert.project),
        ...(model.project !== "" ? [model.project] : []),
      ]),
    ].sort((a, b) => a.localeCompare(b))
    const environments = [
      ...new Set([
        ...alerts.map((alert) => alert.environment),
        ...(model.environment !== "" ? [model.environment] : []),
      ]),
    ].sort((a, b) => a.localeCompare(b))
    const activePopoverCount =
      (model.project !== "" ? 1 : 0) + (model.environment !== "" ? 1 : 0)
    const hasFilterOptions = projects.length > 0 || environments.length > 0
    const pageNumber = model.history.length + 1
    return h.section
      .class("read-panel sentry-panel")
      .attr("aria-label", "Admitted Sentry alerts")
      .children(
        h.div.class("underline-tabs-bar sentry-toolbar").children(
          AppToggleGroup(h, {
            key: "sentry-level",
            className: "underline-tabs",
            value: model.level,
            ariaLabel: "Alert level",
            items: levelItems,
            onChange: (level) => SentryPanelMessage.PickedLevel({ level }),
          }),
          h.div.class("sentry-toolbar-right").children(
            hasFilterOptions &&
              Popover(h, {
                key: "sentry-filters-popover",
                props: {
                  open: model.filtersOpen,
                  side: "bottom",
                  align: "end",
                  sideOffset: 6,
                },
                onEmit: {
                  RequestedOpen: () => SentryPanelMessage.OpenedFilters(),
                  RequestedClose: () => SentryPanelMessage.ClosedFilters(),
                  Settled: () => undefined,
                },
                view: (popover) =>
                  h.div.class("sentry-filter-popover").children(
                    popover
                      .trigger({
                        element: h.button
                          .class(
                            activePopoverCount > 0
                              ? "btn-ghost has-active"
                              : "btn-ghost",
                          )
                          .attr(
                            "aria-label",
                            activePopoverCount > 0
                              ? `Filter (${activePopoverCount} active)`
                              : "Filter",
                          ),
                      })
                      .children(
                        h.span.class("icon-filter").attr("aria-hidden", "true"),
                        "Filter",
                        activePopoverCount > 0 &&
                          h.span
                            .class("sentry-filter-badge")
                            .children(String(activePopoverCount)),
                      ),
                    popover
                      .portal(h.dialog.class("kit-popover-portal"))
                      ?.children(
                        popover
                          .positioner(h.div.class("kit-popover-positioner"))
                          .children(
                            popover
                              .popup(
                                h.div.class("kit-popover-popup sentry-menu"),
                              )
                              .children(
                                h.div
                                  .class("sentry-menu-header")
                                  .children(
                                    popover
                                      .title(h.h3.class("sentry-menu-title"))
                                      .children("Filter alerts"),
                                    activePopoverCount > 0 &&
                                      h.button
                                        .attr("type", "button")
                                        .class("sentry-menu-reset")
                                        .on(
                                          "click",
                                          SentryPanelMessage.ClickedClearFilters(),
                                        )
                                        .children("Reset"),
                                  ),
                                projects.length > 0 &&
                                  h.div.class("sentry-menu-field").children(
                                    h.span
                                      .class("sentry-menu-label")
                                      .children("Project"),
                                    AppSelect(h, {
                                      key: "sentry-project",
                                      props: {
                                        value: model.project,
                                        ariaLabel: "Filter alerts by project",
                                        items: [
                                          { value: "", label: "All projects" },
                                          ...projects.map((project) => ({
                                            value: project,
                                            label: project,
                                          })),
                                        ],
                                      },
                                      onEmit: {
                                        Picked: ({ value }) =>
                                          SentryPanelMessage.PickedProject({
                                            project: value,
                                          }),
                                      },
                                    }),
                                  ),
                                environments.length > 0 &&
                                  h.div.class("sentry-menu-field").children(
                                    h.span
                                      .class("sentry-menu-label")
                                      .children("Environment"),
                                    AppSelect(h, {
                                      key: "sentry-environment",
                                      props: {
                                        value: model.environment,
                                        ariaLabel:
                                          "Filter alerts by environment",
                                        items: [
                                          {
                                            value: "",
                                            label: "All environments",
                                          },
                                          ...environments.map(
                                            (environment) => ({
                                              value: environment,
                                              label: environment,
                                            }),
                                          ),
                                        ],
                                      },
                                      onEmit: {
                                        Picked: ({ value }) =>
                                          SentryPanelMessage.PickedEnvironment({
                                            environment: value,
                                          }),
                                      },
                                    }),
                                  ),
                              ),
                          ),
                      ),
                  ),
              }),
            h.span
              .class("sentry-page-indicator")
              .attr("role", "status")
              .children(`Sentry page ${pageNumber}`),
            h.button
              .attr("type", "button")
              .class("btn-ghost btn-icon")
              .attr("title", "Refresh Sentry")
              .disabled(h.queries.sentry.waiting)
              .on("click", SentryPanelMessage.ClickedRefresh())
              .children(
                h.span.class("icon-refresh").attr("aria-hidden", "true"),
                h.span.class("btn-icon-label").children("Refresh Sentry"),
              ),
          ),
        ),
        activePopoverCount > 0 &&
          h.div.class("sentry-active-filters").children(
            model.project !== "" &&
              h.button
                .attr("type", "button")
                .class("filter-chip")
                .on("click", SentryPanelMessage.PickedProject({ project: "" }))
                .children(`Project: ${model.project}`, h.span.children("×")),
            model.environment !== "" &&
              h.button
                .attr("type", "button")
                .class("filter-chip")
                .on(
                  "click",
                  SentryPanelMessage.PickedEnvironment({ environment: "" }),
                )
                .children(`Env: ${model.environment}`, h.span.children("×")),
            h.button
              .attr("type", "button")
              .class("clear-filters")
              .on("click", SentryPanelMessage.ClickedClearFilters())
              .children("Clear"),
          ),
        AsyncResult.match(result, {
          onInitial: () =>
            h.div.class("sentry-feed is-loading").children(
              h.p
                .class("sr-only")
                .attr("role", "status")
                .children("Reading admitted Sentry alerts…"),
              [0, 1, 2, 3, 4].map((index) =>
                h.div
                  .key(String(index))
                  .class("skeleton-row")
                  .children(
                    h.span.class("skeleton-pill"),
                    h.span.class("skeleton-line is-medium"),
                    h.span.class("skeleton-line is-short"),
                  ),
              ),
            ),
          onFailure: ({ cause, previousSuccess }) =>
            h.div.class("projection-content").children(
              ReadFailureView(
                h,
                cause,
                Option.isSome(previousSuccess),
                "Sentry alert history is not connected to this dashboard. Refresh cannot enable the integration.",
              ),
              Option.match(previousSuccess, {
                onNone: () => null,
                onSome: ({ value }) =>
                  PageBody(h, value, model, model.history.length > 0, true),
              }),
            ),
          onSuccess: ({ value }) =>
            PageBody(h, value, model, model.history.length > 0, false),
        }),
      )
  },
})

export const SentryPanel = SentryPanelNoDeps.pipe(
  Component.provide(ListSentry.layer),
)
