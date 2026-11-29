import { GetHostStatus } from "#queries/host-status"
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { ReadFailureView } from "../components/read-failure.ts"
import { HostStatusView } from "./status.ts"

const HostPanelMessage = UiSchema.TaggedEnum({ ClickedRefresh: {} })

const RefreshHostStatus = Command.make("RefreshHostStatus", { args: {} }, () =>
  GetHostStatus.invalidate().pipe(Effect.as(Component.noop)),
)

export const HostPanelNoDeps = Html.component({
  name: "HostPanel",
  model: Schema.Struct({}),
  message: HostPanelMessage,
  queries: { status: { query: GetHostStatus, args: () => ({}) } },
}).make({
  init: () => ({}),
  update: {
    ClickedRefresh: ($) =>
      $.queries.status.waiting ? $.model : $.run(RefreshHostStatus.make({})),
  },
  view: (h) =>
    h.section
      .class("read-panel")
      .attr("aria-label", "Host observations")
      .children(
        h.div
          .class("read-toolbar")
          .children(
            h.p.children("Host resource observations"),
            h.button
              .attr("type", "button")
              .disabled(h.queries.status.waiting)
              .on("click", HostPanelMessage.ClickedRefresh())
              .children("Refresh host"),
          ),
        AsyncResult.match(h.queries.status, {
          onInitial: () =>
            h.p.attr("role", "status").children("Reading host observations…"),
          onFailure: ({ cause, previousSuccess }) =>
            h.div.class("projection-content").children(
              ReadFailureView(h, cause, Option.isSome(previousSuccess)),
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
