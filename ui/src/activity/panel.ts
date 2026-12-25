import { ActivityCursor, ActivityPage } from "#domain/activity"
import { ReadFailure } from "#domain/projection"
import { ListActivity } from "#queries/list-activity"
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { ReadFailureView } from "../components/read-failure.ts"
import { ActivityTurns } from "./turns.ts"
import { RefreshProps, retainedResult } from "../lifecycle/refresh.ts"

const ActivityPanelMessage = UiSchema.TaggedEnum({
  ClickedRefresh: {},
  ClickedOlder: {},
  ClickedNewer: {},
  ChangedActivity: {},
})

const RefreshActivity = Command.make("RefreshActivity", { args: {} }, () =>
  ListActivity.invalidate().pipe(Effect.as(Component.noop)),
)

const ActivityPanelDef = Html.component({
  name: "ActivityPanel",
  props: RefreshProps,
  model: Schema.Struct({
    retained: AsyncResult.Schema({ success: ActivityPage, error: ReadFailure }),
    before: Schema.NullOr(ActivityCursor),
    history: Schema.Array(Schema.NullOr(ActivityCursor)),
  }),
  message: ActivityPanelMessage,
  queries: {
    activity: {
      query: ListActivity,
      args: ({ model, props }) =>
        props.active !== false ? { before: model.before } : undefined,
      onChange: () => ActivityPanelMessage.ChangedActivity(),
    },
  },
})

const PageBody = ActivityPanelDef.fragment(
  (
    h,
    page: ActivityPage,
    pageNumber: number,
    canGoNewer: boolean,
    stale: boolean,
  ) =>
    h.div.class("projection-content").children(
      h.p.attr("role", "status").children(`Activity page ${pageNumber}`),
      ActivityTurns(h, page),
      h.div.class("pagination").children(
        h.button
          .attr("type", "button")
          .disabled(stale || h.queries.activity.waiting || !canGoNewer)
          .on("click", ActivityPanelMessage.ClickedNewer())
          .children("Newer activity"),
        h.button
          .attr("type", "button")
          .disabled(stale || h.queries.activity.waiting || page.next === null)
          .on("click", ActivityPanelMessage.ClickedOlder())
          .children("Older activity"),
      ),
    ),
)

export const ActivityPanelNoDeps = ActivityPanelDef.make({
  init: () => ({ before: null, history: [], retained: AsyncResult.initial() }),
  update: {
    ChangedActivity: ($) =>
      $.evolve({
        retained: retainedResult($.queries.activity, $.model.retained),
      }),
    ClickedRefresh: ($) =>
      $.queries.activity.waiting ? $.model : $.run(RefreshActivity.make({})),
    ClickedOlder: ($) => {
      if (
        $.queries.activity.waiting ||
        !AsyncResult.isSuccess($.queries.activity)
      )
        return $.model
      const next = $.queries.activity.value.next
      if (next === null) return $.model
      return $.evolve({
        before: next,
        history: [...$.model.history, $.model.before],
      })
    },
    ClickedNewer: ($) => {
      if (
        $.queries.activity.waiting ||
        !AsyncResult.isSuccess($.queries.activity) ||
        $.model.history.length === 0
      )
        return $.model
      return $.evolve({
        before: $.model.history.at(-1) ?? null,
        history: $.model.history.slice(0, -1),
      })
    },
  },
  view: (h, model) =>
    h.section
      .class("read-panel")
      .attr("aria-label", "Persisted activity")
      .children(
        h.div
          .class("read-toolbar")
          .children(
            h.button
              .attr("type", "button")
              .class("btn-ghost")
              .disabled(h.queries.activity.waiting)
              .on("click", ActivityPanelMessage.ClickedRefresh())
              .children(
                h.span.class("icon-refresh").attr("aria-hidden", "true"),
                "Refresh activity",
              ),
          ),
        AsyncResult.match(retainedResult(h.queries.activity, model.retained), {
          onInitial: () =>
            h.p.attr("role", "status").children("Reading activity metadata…"),
          onFailure: ({ cause, previousSuccess }) =>
            h.div.class("projection-content").children(
              ReadFailureView(h, cause, Option.isSome(previousSuccess)),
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

export const ActivityPanel = ActivityPanelNoDeps.pipe(
  Component.provide(ListActivity.layer),
)
