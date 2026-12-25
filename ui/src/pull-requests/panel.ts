import {
  GitHubReadFailure,
  PullRequest,
  PullRequestPage,
  PullRequestScope,
} from "#domain/pull-requests"
import {
  ListPullRequests,
  PullRequestRefresh,
  readPullRequestPage,
} from "#queries/pull-requests"
import { Command, Component, Mount, Router, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Layer, Option, Ref, Schema } from "effect"
import { HttpClient } from "effect/http"
import { AsyncResult } from "effect/reactivity"
import { AppAutocomplete, AppToggleGroup } from "../components/kit.ts"
import { retainedResult } from "../lifecycle/refresh.ts"
import { AppRoute, PullRequestsRoute } from "../routes.ts"
import { PullRequestFailure } from "./failure.ts"
import { PullRequestRows, PullRequestSkeleton } from "./list.ts"
import { ObserveLoadMore } from "./observe.ts"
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
  ClickedScope: { scope: PullRequestScope },
  UpdatedSearch: { value: Schema.String },
  UpdatedRepository: { value: Schema.String },
  ClickedRepository: { value: Schema.String },
  AppliedFilters: { seq: Schema.Natural },
  ChangedRequests: {},
  ClickedRefresh: {},
  ClickedLoadMore: {},
  LoadedMore: { key: Schema.String, page: PullRequestPage },
  FailedLoadMore: { key: Schema.String, reason: GitHubReadFailure },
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

class LoadMorePullRequests extends Command.Service<LoadMorePullRequests>()(
  "LoadMorePullRequests",
  {
    args: {
      key: Schema.String,
      scope: PullRequestScope,
      search: Schema.String,
      repository: Schema.NullOr(Schema.String),
      after: Schema.String,
    },
    success: PullRequestsPanelMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient
      return ({ key, scope, search, repository, after }) =>
        readPullRequestPage(client, {
          scope,
          search,
          repository,
          after,
        }).pipe(
          Effect.match({
            onSuccess: (page) =>
              PullRequestsPanelMessage.LoadedMore({ key, page }),
            onFailure: (reason) =>
              PullRequestsPanelMessage.FailedLoadMore({ key, reason }),
          }),
        )
    }),
  )
}

const DebouncePullRequestFilters = Command.make(
  "DebouncePullRequestFilters",
  { args: { seq: Schema.Natural } },
  ({ seq }) =>
    Effect.sleep("250 millis").pipe(
      Effect.as(PullRequestsPanelMessage.AppliedFilters({ seq })),
    ),
)

const repositoryValid = (value: string) =>
  value === "" || /^[a-zA-Z0-9_-]+\/(?!\.{1,2}$)[a-zA-Z0-9_.-]+$/.test(value)

const queryKeyOf = (route: PullRequestsRoute) =>
  JSON.stringify([
    route.search.scope,
    route.search.q,
    route.search.repository,
    route.search.after,
  ])

const mergePullRequests = (
  first: ReadonlyArray<PullRequest>,
  extra: ReadonlyArray<PullRequest>,
): ReadonlyArray<PullRequest> => {
  if (extra.length === 0) return first
  const seen = new Set(first.map((pr) => `${pr.repository}#${pr.number}`))
  const combined = [...first]
  for (const pr of extra) {
    const id = `${pr.repository}#${pr.number}`
    if (!seen.has(id)) {
      seen.add(id)
      combined.push(pr)
    }
  }
  return combined
}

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
    retained: AsyncResult.Schema({
      success: PullRequestPage,
      error: GitHubReadFailure,
    }),
    searchDraft: Schema.String,
    repositoryDraft: Schema.String,
    filterSeq: Schema.Natural,
    pendingFilter: Schema.Boolean,
    streamKey: Schema.String,
    extraRequests: Schema.Array(PullRequest),
    streamNext: Schema.NullOr(Schema.String),
    streamedPages: Schema.Natural,
    loadingMore: Schema.Boolean,
    loadMoreError: Schema.NullOr(GitHubReadFailure),
    knownRepositories: Schema.Array(Schema.String),
  }),
  message: PullRequestsPanelMessage,
  queries: {
    requests: {
      query: ListPullRequests,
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
      onChange: () => PullRequestsPanelMessage.ChangedRequests(),
    },
  },
}).make({
  init: ($) => ({
    history: [],
    retained: AsyncResult.initial(),
    searchDraft: $.props.route.search.q,
    repositoryDraft: $.props.route.search.repository,
    filterSeq: 0,
    pendingFilter: false,
    streamKey: queryKeyOf($.props.route),
    extraRequests: [],
    streamNext: null,
    streamedPages: 0,
    loadingMore: false,
    loadMoreError: null,
    knownRepositories:
      $.props.route.search.repository !== ""
        ? [$.props.route.search.repository]
        : [],
  }),
  update: {
    ChangedRequests: ($) => {
      const key = queryKeyOf($.props.route)
      const resetStream = $.model.streamKey !== key
      const repos = new Set($.model.knownRepositories)
      if (AsyncResult.isSuccess($.queries.requests)) {
        for (const pr of $.queries.requests.value.requests) {
          repos.add(pr.repository)
        }
      }
      return $.evolve({
        retained: retainedResult($.queries.requests, $.model.retained),
        knownRepositories: [...repos].sort((a, b) => a.localeCompare(b)),
        ...(resetStream
          ? {
              streamKey: key,
              extraRequests: [],
              streamNext: null,
              streamedPages: 0,
              loadingMore: false,
              loadMoreError: null,
            }
          : {}),
      })
    },
    ClickedScope: ($, { scope }) =>
      $.evolve({
        history: [],
        pendingFilter: false,
        filterSeq: $.model.filterSeq + 1,
        extraRequests: [],
        streamNext: null,
        streamedPages: 0,
        loadingMore: false,
        loadMoreError: null,
      }).run(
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
    UpdatedSearch: ($, { value }) => {
      const seq = $.model.filterSeq + 1
      return $.evolve({
        searchDraft: value,
        repositoryDraft: $.model.pendingFilter
          ? $.model.repositoryDraft
          : $.props.route.search.repository,
        filterSeq: seq,
        pendingFilter: true,
      }).run(DebouncePullRequestFilters.make({ seq }))
    },
    UpdatedRepository: ($, { value }) => {
      const seq = $.model.filterSeq + 1
      return $.evolve({
        searchDraft: $.model.pendingFilter
          ? $.model.searchDraft
          : $.props.route.search.q,
        repositoryDraft: value,
        filterSeq: seq,
        pendingFilter: true,
      }).run(DebouncePullRequestFilters.make({ seq }))
    },
    AppliedFilters: ($, { seq }) => {
      if (seq !== $.model.filterSeq || !$.model.pendingFilter) return $.model
      const repoDraft = $.model.repositoryDraft.trim()
      const applyRepo = repositoryValid(repoDraft)
      return $.evolve({
        history: [],
        pendingFilter: !applyRepo,
        extraRequests: [],
        streamNext: null,
        streamedPages: 0,
        loadingMore: false,
        loadMoreError: null,
      }).run(
        Router.patchSearch(AppRoute, $.props.route, {
          q: $.model.searchDraft,
          ...(applyRepo ? { repository: repoDraft } : {}),
          after: undefined,
          page: undefined,
        }).pipe(Command.asNoop),
      )
    },
    ClickedRepository: ($, { value }) =>
      $.evolve({
        history: [],
        repositoryDraft: value,
        pendingFilter: false,
        filterSeq: $.model.filterSeq + 1,
        extraRequests: [],
        streamNext: null,
        streamedPages: 0,
        loadingMore: false,
        loadMoreError: null,
      }).run(
        Router.patchSearch(
          AppRoute,
          $.props.route,
          {
            repository: value,
            after: undefined,
            page: undefined,
          },
          { history: "push" },
        ).pipe(Command.asNoop),
      ),
    ClickedRefresh: ($) =>
      $.queries.requests.waiting
        ? $.model
        : $.evolve({
            extraRequests: [],
            streamNext: null,
            streamedPages: 0,
            loadingMore: false,
            loadMoreError: null,
          }).run(RefreshPullRequests.make({})),
    ClickedLoadMore: ($) => {
      if (
        $.model.loadingMore ||
        $.queries.requests.waiting ||
        !AsyncResult.isSuccess($.queries.requests)
      )
        return $.model
      const key = queryKeyOf($.props.route)
      const sameStream = $.model.streamKey === key && $.model.streamedPages > 0
      const after = sameStream
        ? $.model.streamNext
        : $.queries.requests.value.next
      if (after === null) return $.model
      return $.evolve({
        streamKey: key,
        loadingMore: true,
        loadMoreError: null,
      }).run(
        LoadMorePullRequests.make({
          key,
          scope: $.props.route.search.scope,
          search: $.props.route.search.q,
          repository:
            $.props.route.search.repository === ""
              ? null
              : $.props.route.search.repository,
          after,
        }),
      )
    },
    LoadedMore: ($, { key, page }) => {
      if (key !== queryKeyOf($.props.route)) return $.model
      const repos = new Set($.model.knownRepositories)
      for (const pr of page.requests) repos.add(pr.repository)
      return $.evolve({
        streamKey: key,
        extraRequests: mergePullRequests($.model.extraRequests, page.requests),
        streamNext: page.next,
        streamedPages: $.model.streamedPages + 1,
        loadingMore: false,
        loadMoreError: null,
        knownRepositories: [...repos].sort((a, b) => a.localeCompare(b)),
      })
    },
    FailedLoadMore: ($, { key, reason }) => {
      if (key !== queryKeyOf($.props.route)) return $.model
      return $.evolve({
        loadingMore: false,
        loadMoreError: reason,
      })
    },
    ClickedNext: ($) => {
      if (
        $.queries.requests.waiting ||
        !AsyncResult.isSuccess($.queries.requests)
      )
        return $.model
      const key = queryKeyOf($.props.route)
      const sameStream = $.model.streamKey === key && $.model.streamedPages > 0
      const after = sameStream
        ? $.model.streamNext
        : $.queries.requests.value.next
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
            extraRequests: [],
            streamNext: null,
            streamedPages: 0,
            loadingMore: false,
            loadMoreError: null,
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
            extraRequests: [],
            streamNext: null,
            streamedPages: 0,
            loadingMore: false,
            loadMoreError: null,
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
      $.evolve({
        history: [],
        extraRequests: [],
        streamNext: null,
        streamedPages: 0,
        loadingMore: false,
        loadMoreError: null,
      }).run(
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

    const searchInput = model.pendingFilter ? model.searchDraft : state.q
    const repositoryInput = model.pendingFilter
      ? model.repositoryDraft
      : state.repository
    const key = queryKeyOf(props.route)
    const sameStream = model.streamKey === key && model.streamedPages > 0
    const current = retainedResult(h.queries.requests, model.retained)
    const waiting = h.queries.requests.waiting

    const mergedPage = (value: PullRequestPage): PullRequestPage =>
      sameStream
        ? {
            ...value,
            requests: mergePullRequests(value.requests, model.extraRequests),
            next: model.streamNext,
          }
        : value

    const effectiveNext =
      AsyncResult.isSuccess(h.queries.requests) && !waiting
        ? sameStream
          ? model.streamNext
          : h.queries.requests.value.next
        : null

    const renderRows = (value: PullRequestPage, updating: boolean) =>
      PullRequestRows(
        h,
        mergedPage(value),
        (request) => PullRequestsPanelMessage.ClickedPullRequest({ request }),
        {
          activeRepository: state.repository,
          onRepositoryClick: (repository) =>
            PullRequestsPanelMessage.ClickedRepository({
              value: state.repository === repository ? "" : repository,
            }),
          updating,
        },
      )

    const repositoryItems = [
      ...new Set([
        ...model.knownRepositories,
        ...(state.repository !== "" ? [state.repository] : []),
      ]),
    ]
      .sort((a, b) => a.localeCompare(b))
      .map((repository) => ({ value: repository, label: repository }))
    const repoSearchActive =
      repositoryInput.trim() !== "" && !repositoryValid(repositoryInput.trim())
    const hasMatchingRepoSuggestion =
      repoSearchActive &&
      repositoryItems.some((item) =>
        item.label.toLowerCase().includes(repositoryInput.trim().toLowerCase()),
      )

    return h.section
      .class("read-panel pull-panel")
      .attr("aria-label", "Open pull requests")
      .children(
        h.div.class("pull-filters").children(
          h.div.class("pull-search").children(
            h.label.class("search-field pull-search-input").children(
              h.span.class("icon-search").attr("aria-hidden", "true"),
              h.input
                .attr("type", "search")
                .attr("aria-label", "Title")
                .attr("maxlength", "120")
                .attr("placeholder", "Search open pull requests…")
                .value(searchInput)
                .on("input", ({ value }) =>
                  PullRequestsPanelMessage.UpdatedSearch({ value }),
                ),
            ),
            AppAutocomplete(h, {
              key: "pull-repository-picker",
              props: {
                ariaLabel: "Repository",
                value: repositoryInput,
                items: repositoryItems,
                placeholder: "All repositories",
                emptyText:
                  "No loaded repository matches — type owner/repository to search GitHub",
                maxLength: 240,
                invalid: repoSearchActive && !hasMatchingRepoSuggestion,
              },
              onEmit: {
                Updated: ({ value, picked }) =>
                  picked
                    ? PullRequestsPanelMessage.ClickedRepository({ value })
                    : PullRequestsPanelMessage.UpdatedRepository({ value }),
              },
            }),
            h.button
              .attr("type", "button")
              .class("btn-ghost btn-icon pull-refresh-btn")
              .attr("title", "Refresh pull requests")
              .disabled(waiting)
              .on("click", PullRequestsPanelMessage.ClickedRefresh())
              .children(
                h.span.class("icon-refresh").attr("aria-hidden", "true"),
                h.span
                  .class("btn-icon-label")
                  .children("Refresh pull requests"),
              ),
          ),
          h.div.class("underline-tabs-bar pull-scopes-bar").children(
            AppToggleGroup(h, {
              key: "pull-scopes",
              value: state.scope,
              ariaLabel: "Pull request scope",
              className: "underline-tabs pull-scopes",
              items: scopes,
              onChange: (scope) =>
                PullRequestsPanelMessage.ClickedScope({ scope }),
            }),
          ),
        ),
        (waiting || model.loadingMore) &&
          h.div
            .class("pull-progress")
            .attr("aria-hidden", "true")
            .children(h.span.class("pull-progress-bar")),
        repoSearchActive &&
          !hasMatchingRepoSuggestion &&
          h.p
            .class("field-hint is-error")
            .attr("role", "status")
            .children(
              "Pick a repository from the list, enter owner/repository, or clear the filter.",
            ),
        AsyncResult.match(current, {
          onInitial: () =>
            h.div.children(
              h.p
                .class("sr-only")
                .attr("role", "status")
                .children("Reading open pull requests…"),
              PullRequestSkeleton(h),
            ),
          onFailure: ({ cause, previousSuccess }) =>
            h.div.class("projection-content").children(
              PullRequestFailure(h, cause, Option.isSome(previousSuccess)),
              Option.match(previousSuccess, {
                onNone: () => null,
                onSome: ({ value }) => renderRows(value, false),
              }),
            ),
          onSuccess: ({ value }) => renderRows(value, waiting),
        }),
        model.loadingMore &&
          h.div
            .class("pull-streaming-more")
            .children(
              h.p
                .class("sr-only")
                .attr("role", "status")
                .children("Loading more pull requests…"),
              PullRequestSkeleton(h, { groups: 1, rows: 2 }),
            ),
        model.loadMoreError !== null &&
          h.p
            .class("warning")
            .attr("role", "alert")
            .children(
              "Could not load the next batch of pull requests. Try loading more again.",
            ),
        effectiveNext !== null &&
          h.div
            .class("pull-load-more")
            .onMount(
              ObserveLoadMore({
                cursor: model.loadingMore ? "" : effectiveNext,
              }).pipe(
                Mount.map(() => PullRequestsPanelMessage.ClickedLoadMore()),
              ),
            )
            .children(
              h.button
                .attr("type", "button")
                .disabled(model.loadingMore || waiting)
                .on("click", PullRequestsPanelMessage.ClickedLoadMore())
                .children(
                  model.loadingMore
                    ? "Loading more…"
                    : "Load more pull requests",
                ),
            ),
        h.div.class("pagination").children(
          h.button
            .attr("type", "button")
            .disabled(state.page <= 1 || waiting)
            .on("click", PullRequestsPanelMessage.ClickedFirst())
            .children("First page"),
          h.button
            .attr("type", "button")
            .disabled(model.history.length === 0 || waiting)
            .on("click", PullRequestsPanelMessage.ClickedPrevious())
            .children("Previous pull requests"),
          h.span.children(`Page ${state.page}`),
          h.button
            .attr("type", "button")
            .disabled(waiting || effectiveNext === null)
            .on("click", PullRequestsPanelMessage.ClickedNext())
            .children("Next pull requests"),
        ),
      )
  },
})

export const PullRequestsPanel = PullRequestsPanelNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      ListPullRequests.layer,
      RefreshPullRequests.layer,
      LoadMorePullRequests.layer,
    ).pipe(Layer.provide(PullRequestRefresh.layer)),
  ),
)
