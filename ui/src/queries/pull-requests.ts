import {
  GitHubReadFailure,
  PullRequestDetail,
  PullRequestPage,
  PullRequestScope,
} from "#domain/pull-requests"
import { Query } from "@effect/ui"
import { Context, Effect, Layer, Option, Ref, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http"

const FailureResponse = Schema.Struct({
  error: Schema.Struct({ reason: GitHubReadFailure }),
})
const read = Effect.fn("PullRequests.read")(function* <
  S extends Schema.Constraint,
>(client: HttpClient.HttpClient, path: string, schema: S, refresh = false) {
  const headers: Record<string, string> = { accept: "application/json" }
  if (refresh) headers["cache-control"] = "no-cache"
  const requestInit = yield* Effect.serviceOption(FetchHttpClient.RequestInit)
  return yield* client.get(path, { headers }).pipe(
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
    Effect.provideService(FetchHttpClient.RequestInit, {
      ...Option.getOrElse(requestInit, (): RequestInit => ({})),
      cache: "default",
    }),
  )
})

export const readPullRequestPage = (
  client: HttpClient.HttpClient,
  input: {
    readonly scope: typeof PullRequestScope.Type
    readonly search: string
    readonly repository: string | null
    readonly after: string | null
    readonly refresh?: boolean
  },
) => {
  const query = new URLSearchParams({
    scope: input.scope,
    search: input.search,
  })
  if (input.repository !== null) query.set("repository", input.repository)
  if (input.after !== null) query.set("after", input.after)
  return read(
    client,
    `/api/pull-requests?${query}`,
    PullRequestPage,
    input.refresh ?? false,
  )
}

export class PullRequestRefresh extends Context.Service<
  PullRequestRefresh,
  Ref.Ref<boolean>
>()("chad-ui/PullRequestRefresh") {
  static readonly layer = Layer.effect(this, Ref.make(false))
}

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
      const refresh = yield* PullRequestRefresh
      return Effect.fn("PullRequests.list")(function* ({
        scope,
        search,
        repository,
        after,
      }) {
        const bypass = yield* Ref.getAndSet(refresh, false)
        return yield* readPullRequestPage(client, {
          scope,
          search,
          repository,
          after,
          refresh: bypass,
        })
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
