import { GetPullRequest } from "#queries/pull-requests"
import { Command, Component, Mount, Router, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { PullRequestFailure } from "./failure.ts"
import { AttachPullRequestTree, RenderPullRequestDiff } from "./mounts.ts"
import { AppRoute, PullRequestRoute } from "../routes.ts"

const PullRequestViewerMessage = UiSchema.TaggedEnum({
  PickedChangedFile: { path: Schema.String },
  ClickedSplit: {},
  ClickedUnified: {},
  ClickedNextFiles: {},
  ClickedPreviousFiles: {},
})
export const PullRequestViewerNoDeps = Html.component({
  name: "PullRequestViewer",
  props: Schema.Struct({ route: PullRequestRoute, active: Schema.Boolean }),
  model: Schema.Struct({}),
  message: PullRequestViewerMessage,
  queries: {
    detail: {
      query: GetPullRequest,
      args: ({ props }) =>
        props.active
          ? {
              repository: `${props.route.params.owner}/${props.route.params.repository}`,
              number: props.route.params.number,
              head: props.route.search.head || null,
              base: props.route.search.base || null,
              page: props.route.search.files,
            }
          : undefined,
    },
  },
}).make({
  init: () => ({}),
  update: {
    PickedChangedFile: ($, { path }) =>
      $.run(
        Router.patchSearch(AppRoute, $.props.route, { file: path }).pipe(
          Command.asNoop,
        ),
      ),
    ClickedSplit: ($) =>
      $.run(
        Router.patchSearch(AppRoute, $.props.route, { layout: "split" }).pipe(
          Command.asNoop,
        ),
      ),
    ClickedUnified: ($) =>
      $.run(
        Router.patchSearch(AppRoute, $.props.route, { layout: "unified" }).pipe(
          Command.asNoop,
        ),
      ),
    ClickedNextFiles: ($) => {
      if (
        $.queries.detail.waiting ||
        !AsyncResult.isSuccess($.queries.detail) ||
        $.queries.detail.value.nextPage === null
      )
        return $.model
      return $.run(
        Router.patchSearch(
          AppRoute,
          $.props.route,
          {
            files: $.queries.detail.value.nextPage,
            file: undefined,
            head: $.queries.detail.value.request.head,
            base: $.queries.detail.value.request.base,
          },
          { history: "push" },
        ).pipe(Command.asNoop),
      )
    },
    ClickedPreviousFiles: ($) =>
      $.queries.detail.waiting || $.props.route.search.files <= 1
        ? $.model
        : $.run(
            Router.patchSearch(
              AppRoute,
              $.props.route,
              {
                files: $.props.route.search.files - 1,
                file: undefined,
              },
              { history: "push" },
            ).pipe(Command.asNoop),
          ),
  },
  view: (h) => {
    const props = h.props
    const state = props.route.search
    const request = AsyncResult.isSuccess(h.queries.detail)
      ? h.queries.detail.value.request
      : null
    const repository = `${props.route.params.owner}/${props.route.params.repository}`
    return h.section
      .class("pull-detail")
      .attr("aria-label", "Pull request changes")
      .children(
        h.header.class("pull-detail-heading").children(
          h.h2.children(
            request?.title ?? `${repository} #${props.route.params.number}`,
          ),
          h.p.children(
            request === null
              ? "Reading pull request metadata…"
              : `${request.repository} #${request.number} by ${request.author}`,
          ),
          h.a
            .attr(
              "href",
              request?.url ??
                `https://github.com/${repository}/pull/${props.route.params.number}`,
            )
            .attr("target", "_blank")
            .attr("rel", "noopener noreferrer")
            .children("Open on GitHub"),
          h.p
            .class("pull-meta")
            .children(
              request === null
                ? "Patches are supplied by GitHub."
                : `Reading revision ${request.head.slice(0, 7)}. Patches are supplied by GitHub.`,
            ),
        ),
        h.div.class("read-toolbar").children(
          h.div
            .attr("role", "group")
            .attr("aria-label", "Diff layout")
            .children(
              h.button
                .attr("type", "button")
                .attr("aria-pressed", String(state.layout === "split"))
                .on("click", PullRequestViewerMessage.ClickedSplit())
                .children("Split"),
              h.button
                .attr("type", "button")
                .attr("aria-pressed", String(state.layout === "unified"))
                .on("click", PullRequestViewerMessage.ClickedUnified())
                .children("Unified"),
            ),
          h.div.class("pagination").children(
            h.button
              .attr("type", "button")
              .disabled(state.files <= 1 || h.queries.detail.waiting)
              .on("click", PullRequestViewerMessage.ClickedPreviousFiles())
              .children("Previous files"),
            h.span.children(`File page ${state.files}`),
            h.button
              .attr("type", "button")
              .disabled(
                h.queries.detail.waiting ||
                  !AsyncResult.isSuccess(h.queries.detail) ||
                  h.queries.detail.value.nextPage === null,
              )
              .on("click", PullRequestViewerMessage.ClickedNextFiles())
              .children("Next files"),
          ),
        ),
        AsyncResult.match(h.queries.detail, {
          onInitial: () =>
            h.p.attr("role", "status").children("Reading changed files…"),
          onFailure: ({ cause }) => PullRequestFailure(h, cause),
          onSuccess: ({ value }) => {
            const file =
              value.files.find((file) => file.path === state.file) ??
              value.files[0]
            return h.div.children(
              h.p
                .class("pull-coverage")
                .children(
                  `Files ${(state.files - 1) * 100 + (value.files.length === 0 ? 0 : 1)} to ${(state.files - 1) * 100 + value.files.length} of ${value.request.changedFiles}`,
                ),
              value.filesLimited &&
                h.p
                  .class("warning")
                  .children(
                    "GitHub exposes at most 3,000 changed files through this API. Open GitHub for the complete change.",
                  ),
              file === undefined
                ? h.p.children("No changed files were returned.")
                : h.div.class("pull-workbench").children(
                    h.div
                      .class("pull-tree")
                      .attr("aria-label", "Changed files")
                      .onMount(
                        AttachPullRequestTree({
                          files: value.files.map(({ path, status }) => ({
                            path,
                            status,
                          })),
                          selected: file.path,
                        }).pipe(
                          Mount.map((path) =>
                            PullRequestViewerMessage.PickedChangedFile({
                              path,
                            }),
                          ),
                        ),
                      ),
                    h.section
                      .class("pull-diff-pane")
                      .attr("aria-label", `Diff for ${file.path}`)
                      .children(
                        h.h3
                          .class("pull-file-heading")
                          .children(
                            file.path,
                            h.span
                              .class("pull-additions")
                              .children(` +${file.additions}`),
                            h.span
                              .class("pull-deletions")
                              .children(` -${file.deletions}`),
                          ),
                        file.previousPath !== null &&
                          h.p
                            .class("pull-meta")
                            .children(`Previously ${file.previousPath}`),
                        h.div.class("pull-diff").onMount(
                          RenderPullRequestDiff({
                            file,
                            layout: state.layout,
                          }),
                        ),
                      ),
                  ),
            )
          },
        }),
      )
  },
})
export const PullRequestViewer = PullRequestViewerNoDeps.pipe(
  Component.provide(GetPullRequest.layer),
)
