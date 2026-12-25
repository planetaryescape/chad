import { PullRequest, type PullRequestScope } from "#domain/pull-requests"
import { ListPullRequests, PullRequestRefresh } from "#queries/pull-requests"
import { Command, Component, Router, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Layer, Option, Ref, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AppToggleGroup } from "../components/kit.ts"
import { AppRoute, PullRequestsRoute } from "../routes.ts"
import { PullRequestFailure } from "./failure.ts"
import { PullRequestRows } from "./list.ts"
import "./pull-requests.css"

const PullRequestViewer = Component.lazy("PullRequestViewer", () =>
  import("./viewer.ts").then((module) => module.PullRequestViewer),
)
const scopes: ReadonlyArray<{ value: PullRequestScope; label: string }> = [
  { value: "all", label: "All open" },
  { value: "owned", label: "My repositories" },
  { value: "involving", label: "Involving me" },
  { value: "authored", label: "Authored by me" },
  { value: "review_requested", label: "Review requested" },
]
const PullRequestsPanelMessage = UiSchema.TaggedEnum({
  ClickedScope: {
    scope: Schema.Literals([
      "all",
      "owned",
      "involving",
      "authored",
      "review_requested",
    ]),
  },
  UpdatedSearch: { value: Schema.String },
  UpdatedRepository: { value: Schema.String },
  ClickedRefresh: {},
  ClickedNext: {},
  ClickedPrevious: {},
  ClickedFirst: {},
  ClickedPullRequest: { request: PullRequest },
  ClickedBack: {},
})
class RefreshPullRequests extends Command.Service<RefreshPullRequests>()(
  "RefreshPullRequests",
  { args: {}, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const refresh = yield* PullRequestRefresh
      return () =>
        Ref.set(refresh, true).pipe(
          Effect.andThen(ListPullRequests.invalidate()),
          Effect.as(Component.noop),
        )
    }),
  )
}
const repositoryValid = (value: string) =>
  value === "" || /^[a-zA-Z0-9_-]+\/(?!\.{1,2}$)[a-zA-Z0-9_.-]+$/.test(value)

export const PullRequestsPanelNoDeps = Html.component({
  name: "PullRequestsPanel",
  props: Schema.Struct({
    active: Schema.optionalKey(Schema.Boolean),
    route: PullRequestsRoute,
  }),
  model: Schema.Struct({
    history: Schema.Array(
      Schema.Struct({ page: Schema.Int, after: Schema.String }),
    ),
  }),
  message: PullRequestsPanelMessage,
  queries: {
    requests: {
      query: ListPullRequests,
      debounce: "300 millis",
      args: ({ props }) =>
        props.active !== false &&
        props.route._tag === "PullRequests" &&
        repositoryValid(props.route.search.repository)
          ? {
              scope: props.route.search.scope,
              search: props.route.search.q,
              repository:
                props.route.search.repository === ""
                  ? null
                  : props.route.search.repository,
              after: props.route.search.after || null,
            }
          : undefined,
    },
  },
}).make({
  init: () => ({ history: [] }),
  update: {
    ClickedScope: ($, { scope }) =>
      $.evolve({ history: [] }).run(
        Router.patchSearch(
          AppRoute,
          $.props.route,
          {
            scope,
            after: undefined,
            page: undefined,
          },
          { history: "push" },
        ).pipe(Command.asNoop),
      ),
    UpdatedSearch: ($, { value }) =>
      $.evolve({ history: [] }).run(
        Router.patchSearch(AppRoute, $.props.route, {
          q: value,
          after: undefined,
          page: undefined,
        }).pipe(Command.asNoop),
      ),
    UpdatedRepository: ($, { value }) =>
      $.evolve({ history: [] }).run(
        Router.patchSearch(AppRoute, $.props.route, {
          repository: value,
          after: undefined,
          page: undefined,
        }).pipe(Command.asNoop),
      ),
    ClickedRefresh: ($) =>
      $.queries.requests.waiting
        ? $.model
        : $.run(RefreshPullRequests.make({})),
    ClickedNext: ($) => {
      if (
        $.queries.requests.waiting ||
        !AsyncResult.isSuccess($.queries.requests)
      )
        return $.model
      const after = $.queries.requests.value.next
      return after === null
        ? $.model
        : $.evolve({
            history: [
              ...$.model.history,
              {
                page: $.props.route.search.page,
                after: $.props.route.search.after,
              },
            ],
          }).run(
            Router.patchSearch(
              AppRoute,
              $.props.route,
              {
                after,
                page: $.props.route.search.page + 1,
              },
              { history: "push", scroll: true },
            ).pipe(Command.asNoop),
          )
    },
    ClickedPrevious: ($) =>
      $.queries.requests.waiting || $.model.history.length === 0
        ? $.model
        : $.evolve({
            history: $.model.history.slice(0, -1),
          }).run(
            Router.patchSearch(
              AppRoute,
              $.props.route,
              {
                after: $.model.history.at(-1)?.after,
                page: $.model.history.at(-1)?.page,
              },
              { history: "push", scroll: true },
            ).pipe(Command.asNoop),
          ),
    ClickedFirst: ($) =>
      $.evolve({ history: [] }).run(
        Router.patchSearch(
          AppRoute,
          $.props.route,
          {
            after: undefined,
            page: undefined,
          },
          { history: "push", scroll: true },
        ).pipe(Command.asNoop),
      ),
    ClickedPullRequest: ($, { request }) => {
      const separator = request.repository.indexOf("/")
      return $.run(
        Router.push(
          AppRoute,
          AppRoute.PullRequest({
            params: {
              owner: request.repository.slice(0, separator),
              repository: request.repository.slice(separator + 1),
              number: request.number,
            },
            search: {
              ...$.props.route.search,
              head: request.head,
              base: request.base,
              file: "",
              files: 1,
            },
          }),
        ).pipe(Command.asNoop),
      )
    },
    ClickedBack: ($) =>
      $.run(
        Router.push(
          AppRoute,
          AppRoute.PullRequests({
            search: {
              ...$.props.route.search,
              head: "",
              base: "",
              file: "",
              files: 1,
            },
          }),
        ).pipe(Command.asNoop),
      ),
  },
  view: (h, model) => {
    const props = h.props
    const state = props.route.search
    if (props.route._tag === "PullRequest")
      return h.div.class("read-panel pull-panel").children(
        h.button
          .attr("type", "button")
          .class("pull-back")
          .on("click", PullRequestsPanelMessage.ClickedBack())
          .children("Back to pull requests"),
        PullRequestViewer(h, {
          key: AppRoute.printPath(props.route),
          props: { route: props.route, active: props.active !== false },
          fallback: (result) =>
            h.p
              .attr("role", "status")
              .children(
                result._tag === "Failure"
                  ? "Could not load the diff viewer. Reload to retry."
                  : "Loading the diff viewer…",
              ),
        }),
      )
    return h.section
      .class("read-panel pull-panel")
      .attr("aria-label", "Open pull requests")
      .children(
        h.div.class("pull-filters").children(
          AppToggleGroup(h, {
            key: "pull-scopes",
            value: state.scope,
            ariaLabel: "Pull request scope",
            className: "pull-scopes",
            items: scopes,
            onChange: (scope) =>
              PullRequestsPanelMessage.ClickedScope({ scope }),
          }),
          h.div.class("read-toolbar pull-search").children(
            h.label.children(
              h.span.children("Title"),
              h.input
                .attr("type", "search")
                .attr("maxlength", "120")
                .attr("placeholder", "Search open pull requests")
                .value(state.q)
                .on("input", ({ value }) =>
                  PullRequestsPanelMessage.UpdatedSearch({ value }),
                ),
            ),
            h.label.children(
              h.span.children("Repository"),
              h.input
                .attr("type", "text")
                .attr("maxlength", "240")
                .attr("placeholder", "owner/repository")
                .value(state.repository)
                .attr(
                  "aria-invalid",
                  String(!repositoryValid(state.repository)),
                )
                .on("input", ({ value }) =>
                  PullRequestsPanelMessage.UpdatedRepository({ value }),
                ),
            ),
            h.button
              .attr("type", "button")
              .disabled(h.queries.requests.waiting)
              .on("click", PullRequestsPanelMessage.ClickedRefresh())
              .children("Refresh pull requests"),
          ),
        ),
        !repositoryValid(state.repository)
          ? h.p
              .attr("role", "status")
              .children(
                "Enter a repository as owner/repository, or clear the filter.",
              )
          : AsyncResult.match(h.queries.requests, {
              onInitial: () =>
                h.p
                  .attr("role", "status")
                  .children("Reading open pull requests…"),
              onFailure: ({ cause, previousSuccess }) =>
                h.div.children(
                  PullRequestFailure(h, cause, Option.isSome(previousSuccess)),
                  Option.match(previousSuccess, {
                    onNone: () => null,
                    onSome: ({ value }) =>
                      PullRequestRows(
                        h,
                        value,
                        (request) =>
                          PullRequestsPanelMessage.ClickedPullRequest({
                            request,
                          }),
                        {
                          activeRepository: state.repository,
                          onRepositoryClick: (repository) =>
                            PullRequestsPanelMessage.UpdatedRepository({
                              value:
                                state.repository === repository
                                  ? ""
                                  : repository,
                            }),
                        },
                      ),
                  }),
                ),
              onSuccess: ({ value }) =>
                PullRequestRows(
                  h,
                  value,
                  (request) =>
                    PullRequestsPanelMessage.ClickedPullRequest({ request }),
                  {
                    activeRepository: state.repository,
                    onRepositoryClick: (repository) =>
                      PullRequestsPanelMessage.UpdatedRepository({
                        value:
                          state.repository === repository ? "" : repository,
                      }),
                  },
                ),
            }),
        h.div.class("pagination").children(
          h.button
            .attr("type", "button")
            .disabled(state.page <= 1 || h.queries.requests.waiting)
            .on("click", PullRequestsPanelMessage.ClickedFirst())
            .children("First page"),
          h.button
            .attr("type", "button")
            .disabled(model.history.length === 0 || h.queries.requests.waiting)
            .on("click", PullRequestsPanelMessage.ClickedPrevious())
            .children("Previous pull requests"),
          h.span.children(`Page ${state.page}`),
          h.button
            .attr("type", "button")
            .disabled(
              h.queries.requests.waiting ||
                !AsyncResult.isSuccess(h.queries.requests) ||
                h.queries.requests.value.next === null,
            )
            .on("click", PullRequestsPanelMessage.ClickedNext())
            .children("Next pull requests"),
        ),
      )
  },
})
export const PullRequestsPanel = PullRequestsPanelNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(ListPullRequests.layer, RefreshPullRequests.layer).pipe(
      Layer.provide(PullRequestRefresh.layer),
    ),
  ),
)
