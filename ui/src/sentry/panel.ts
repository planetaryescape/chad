import { SentryPage } from "#domain/sentry"
import { ReadFailure } from "#domain/projection"
import { ListSentry } from "#queries/list-sentry"
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { ReadFailureView } from "../components/read-failure.ts"
import { SentryAlerts } from "./alerts.ts"
import { RefreshProps, retainedResult } from "../lifecycle/refresh.ts"

const SentryPanelMessage = UiSchema.TaggedEnum({
  ClickedRefresh: {},
  ClickedNext: {},
  ClickedPrevious: {},
  ChangedSentry: {},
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

const PageBody = SentryPanelDef.fragment(
  (
    h,
    page: SentryPage,
    pageNumber: number,
    canGoBack: boolean,
    stale: boolean,
  ) =>
    h.div.class("projection-content").children(
      h.p.attr("role", "status").children(`Sentry page ${pageNumber}`),
      SentryAlerts(h, page),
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
    ),
)

export const SentryPanelNoDeps = SentryPanelDef.make({
  init: () => ({ after: null, history: [], retained: AsyncResult.initial() }),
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
      })
    },
  },
  view: (h, model) =>
    h.section
      .class("read-panel")
      .attr("aria-label", "Admitted Sentry alerts")
      .children(
        h.div
          .class("read-toolbar")
          .children(
            h.button
              .attr("type", "button")
              .disabled(h.queries.sentry.waiting)
              .on("click", SentryPanelMessage.ClickedRefresh())
              .children("Refresh Sentry"),
          ),
        AsyncResult.match(retainedResult(h.queries.sentry, model.retained), {
          onInitial: () =>
            h.p
              .attr("role", "status")
              .children("Reading admitted Sentry alerts…"),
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
                  PageBody(
                    h,
                    value,
                    model.history.length + 1,
                    model.history.length > 0,
                    true,
                  ),
              }),
            ),
          onSuccess: ({ value }) =>
            PageBody(
              h,
              value,
              model.history.length + 1,
              model.history.length > 0,
              false,
            ),
        }),
      ),
})

export const SentryPanel = SentryPanelNoDeps.pipe(
  Component.provide(ListSentry.layer),
)
