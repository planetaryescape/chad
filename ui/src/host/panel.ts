import { GetHostStatus } from "#queries/host-status"
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { ReadFailureView } from "../components/read-failure.ts"
import { HostStatusView } from "./status.ts"
import { HostStatus } from "#domain/host"
import { ReadFailure } from "#domain/projection"
import { RefreshProps, retainedResult } from "../lifecycle/refresh.ts"

const HostPanelMessage = UiSchema.TaggedEnum({
  ClickedRefresh: {},
  ChangedStatus: {},
})

const RefreshHostStatus = Command.make("RefreshHostStatus", { args: {} }, () =>
  GetHostStatus.invalidate().pipe(Effect.as(Component.noop)),
)

export const HostPanelNoDeps = Html.component({
  name: "HostPanel",
  props: RefreshProps,
  model: Schema.Struct({
    retained: AsyncResult.Schema({ success: HostStatus, error: ReadFailure }),
  }),
  message: HostPanelMessage,
  queries: {
    status: {
      query: GetHostStatus,
      args: ({ props }) => (props.active !== false ? {} : undefined),
      onChange: () => HostPanelMessage.ChangedStatus(),
    },
  },
}).make({
  init: () => ({ retained: AsyncResult.initial() }),
  update: {
    ChangedStatus: ($) =>
      $.evolve({
        retained: retainedResult($.queries.status, $.model.retained),
      }),
    ClickedRefresh: ($) =>
      $.queries.status.waiting ? $.model : $.run(RefreshHostStatus.make({})),
  },
  view: (h, model) =>
    h.section
      .class("read-panel")
      .attr("aria-label", "Host observations")
      .children(
        h.div
          .class("read-toolbar")
          .children(
            h.button
              .attr("type", "button")
              .class("btn-ghost")
              .disabled(h.queries.status.waiting)
              .on("click", HostPanelMessage.ClickedRefresh())
              .children(
                h.span.class("icon-refresh").attr("aria-hidden", "true"),
                "Refresh host",
              ),
          ),
        AsyncResult.match(retainedResult(h.queries.status, model.retained), {
          onInitial: () =>
            h.p.attr("role", "status").children("Reading host observations…"),
          onFailure: ({ cause, previousSuccess }) =>
            h.div.class("projection-content").children(
              ReadFailureView(
                h,
                cause,
                Option.isSome(previousSuccess),
                "Host observations require metrics from a local daemon. This server does not expose those observations.",
              ),
              Option.match(previousSuccess, {
                onNone: () => null,
                onSome: ({ value }) => HostStatusView(h, value),
              }),
            ),
          onSuccess: ({ value }) => HostStatusView(h, value),
        }),
      ),
})

export const HostPanel = HostPanelNoDeps.pipe(
  Component.provide(GetHostStatus.layer),
)
