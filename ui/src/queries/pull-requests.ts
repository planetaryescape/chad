import {
  GitHubReadFailure,
  PullRequestDetail,
  PullRequestPage,
  PullRequestScope,
} from "#domain/pull-requests"
import { Query } from "@effect/ui"
import { Effect, Schema } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"

const FailureResponse = Schema.Struct({
  error: Schema.Struct({ reason: GitHubReadFailure }),
})
const read = Effect.fn("PullRequests.read")(function* <
  S extends Schema.Constraint,
>(client: HttpClient.HttpClient, path: string, schema: S) {
  return yield* client
    .get(path, { headers: { accept: "application/json" } })
    .pipe(
      Effect.flatMap(
        HttpClientResponse.matchStatus({
          "2xx": (response) =>
            HttpClientResponse.schemaBodyJson(schema)(response).pipe(
              Effect.mapError((): GitHubReadFailure => "invalid_response"),
            ),
          orElse: (response) =>
            HttpClientResponse.schemaBodyJson(FailureResponse)(response).pipe(
              Effect.mapError((): GitHubReadFailure => "invalid_response"),
              Effect.flatMap((body) => Effect.fail(body.error.reason)),
            ),
        }),
      ),
      Effect.timeout("30 seconds"),
      Effect.mapError((error): GitHubReadFailure =>
        typeof error === "string" ? error : "unavailable",
      ),
    )
})

export class ListPullRequests extends Query.Service<ListPullRequests>()(
  "chad-ui/ListPullRequests",
  {
    args: {
      scope: PullRequestScope,
      search: Schema.String,
      repository: Schema.NullOr(Schema.String),
      after: Schema.NullOr(Schema.String),
    },
    success: PullRequestPage,
    error: GitHubReadFailure,
    staleTime: "30 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient
      return Effect.fn("PullRequests.list")(function* ({
        scope,
        search,
        repository,
        after,
      }) {
        const query = new URLSearchParams({ scope, search })
        if (repository !== null) query.set("repository", repository)
        if (after !== null) query.set("after", after)
        return yield* read(
          client,
          `/api/pull-requests?${query}`,
          PullRequestPage,
        )
      })
    }),
  )
}
export class GetPullRequest extends Query.Service<GetPullRequest>()(
  "chad-ui/GetPullRequest",
  {
    args: {
      repository: Schema.String,
      number: Schema.Int,
      page: Schema.Int,
      head: Schema.NullOr(Schema.String),
      base: Schema.NullOr(Schema.String),
    },
    success: PullRequestDetail,
    error: GitHubReadFailure,
    staleTime: "30 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient
      return Effect.fn("PullRequests.detail")(function* ({
        repository,
        number,
        page,
        head,
        base,
      }) {
        const query = new URLSearchParams({
          repository,
          number: String(number),
          page: String(page),
        })
        if (head !== null) query.set("head", head)
        if (base !== null) query.set("base", base)
        return yield* read(
          client,
          `/api/pull-requests/detail?${query}`,
          PullRequestDetail,
        )
      })
    }),
  )
}
