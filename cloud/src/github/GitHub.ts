import { Context, Effect, Layer, Match, Schema } from "effect"
import * as M from "./Model.ts"
import { GitHubTransport } from "./Transport.ts"
import { GitHubReadCache } from "./ReadCache.ts"

const Login = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]+$/))
const PageInfo = Schema.Struct({
  hasNextPage: Schema.Boolean,
  endCursor: Schema.NullOr(Schema.String),
})
const Viewer = Schema.Struct({
  viewer: Schema.Struct({
    login: Login,
    organizations: Schema.Struct({
      nodes: Schema.Array(Schema.Struct({ login: Login })),
      pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean }),
    }),
  }),
})
const GraphPullRequest = Schema.Struct({
  repository: Schema.Struct({ nameWithOwner: M.Repository }),
  number: M.Number,
  title: Schema.String,
  isDraft: Schema.Boolean,
  updatedAt: Schema.String,
  author: Schema.NullOr(Schema.Struct({ login: Schema.String })),
  reviewDecision: M.PullRequest.fields.review,
  additions: Schema.Int,
  deletions: Schema.Int,
  changedFiles: Schema.Int,
  headRefOid: Schema.String,
  baseRefOid: Schema.String,
  commits: Schema.Struct({
    nodes: Schema.Array(
      Schema.Struct({
        commit: Schema.Struct({
          statusCheckRollup: Schema.NullOr(
            Schema.Struct({ state: M.PullRequest.fields.checks }),
          ),
        }),
      }),
    ),
  }),
})
const Search = Schema.Struct({
  search: Schema.Struct({
    issueCount: Schema.Int,
    pageInfo: PageInfo,
    nodes: Schema.Array(GraphPullRequest),
  }),
})
const Detail = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({ pullRequest: Schema.NullOr(GraphPullRequest) }),
  ),
})
const FilePath = Schema.String.check(
  Schema.isMaxLength(4096),
  Schema.isPattern(/^[^\0\r\n]+$/),
  Schema.makeFilter(
    (path) =>
      !path.startsWith("/") &&
      path
        .split("/")
        .every((part) => part !== "" && part !== "." && part !== ".."),
  ),
)
const Files = Schema.Array(
  Schema.Struct({
    filename: FilePath,
    previous_filename: Schema.optionalKey(FilePath),
    status: M.FileChange.fields.status,
    additions: Schema.Int,
    deletions: Schema.Int,
    patch: Schema.optionalKey(Schema.String),
  }),
).check(
  Schema.isMaxLength(100),
  Schema.makeFilter(
    (files) =>
      new Set(files.map((file) => file.filename)).size === files.length,
  ),
)
const Cursor = Schema.fromJsonString(
  Schema.Struct({
    query: Schema.String,
    account: Login,
    after: Schema.String,
  }),
)
const fields = `repository { nameWithOwner } number title isDraft updatedAt
author { login } reviewDecision additions deletions changedFiles headRefOid baseRefOid
commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }`
const toRequest = (pr: typeof GraphPullRequest.Type): M.PullRequest => ({
  repository: pr.repository.nameWithOwner,
  number: pr.number,
  title: pr.title,
  author: pr.author?.login ?? "Deleted account",
  draft: pr.isDraft,
  updatedAt: pr.updatedAt,
  url: `https://github.com/${pr.repository.nameWithOwner}/pull/${pr.number}`,
  review: pr.reviewDecision,
  checks: pr.commits.nodes[0]?.commit.statusCheckRollup?.state ?? null,
  additions: pr.additions,
  deletions: pr.deletions,
  changedFiles: pr.changedFiles,
  head: pr.headRefOid,
  base: pr.baseRefOid,
})
export const searchQuery = (
  input: M.ListInput,
  account: string,
  owners: ReadonlyArray<string>,
) => {
  const owned = owners
    .map((owner) => (owner === account ? `user:${owner}` : `org:${owner}`))
    .join(" OR ")
  const scope = Match.value(input.scope).pipe(
    Match.when(
      "all",
      () => `(${owned} OR involves:${account} OR review-requested:${account})`,
    ),
    Match.when("owned", () => `(${owned})`),
    Match.when(
      "involving",
      () => `(involves:${account} OR review-requested:${account})`,
    ),
    Match.when("authored", () => `author:${account}`),
    Match.when("review_requested", () => `review-requested:${account}`),
    Match.exhaustive,
  )
  const query = ["is:pr", "is:open", scope, "sort:updated-desc"]
  if (input.repository !== null) query.push(`repo:${input.repository}`)
  if (input.search.trim() !== "")
    query.push(`in:title ${JSON.stringify(input.search.trim())}`)
  return query.join(" ")
}

export class PullRequests extends Context.Service<
  PullRequests,
  {
    readonly list: (
      input: M.ListInput,
    ) => Effect.Effect<M.PullRequestPage, M.GitHubUnavailable>
    readonly detail: (
      input: M.Selection,
    ) => Effect.Effect<M.PullRequestDetail, M.GitHubUnavailable>
  }
>()("chad/github/PullRequests") {
  static layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const transport = yield* GitHubTransport
      const cache = yield* GitHubReadCache
      const graphql = Effect.fn("GitHub.graphql")(function* <
        S extends Schema.Constraint,
      >(query: string, variables: unknown, schema: S) {
        const result = yield* transport.request("/graphql", {
          query,
          variables,
        })
        const envelope = yield* Schema.decodeUnknownEffect(
          Schema.Struct({
            data: Schema.optionalKey(Schema.Unknown),
            errors: Schema.optionalKey(
              Schema.Array(
                Schema.Struct({
                  type: Schema.optionalKey(Schema.String),
                }),
              ),
            ),
          }),
        )(result).pipe(
          Effect.mapError(
            () => new M.GitHubUnavailable({ reason: "invalid_response" }),
          ),
        )
        if (envelope.errors !== undefined && envelope.errors.length > 0) {
          if (envelope.errors.some((error) => error.type === "RATE_LIMITED")) {
            return yield* new M.GitHubUnavailable({ reason: "rate_limited" })
          }
          if (envelope.errors.some((error) => error.type === "FORBIDDEN")) {
            return yield* new M.GitHubUnavailable({ reason: "forbidden" })
          }
          return yield* new M.GitHubUnavailable({ reason: "unavailable" })
        }
        return yield* Schema.decodeUnknownEffect(schema)(envelope.data).pipe(
          Effect.mapError(
            () => new M.GitHubUnavailable({ reason: "invalid_response" }),
          ),
        )
      })
      const readDetail = Effect.fn("GitHub.readDetail")(function* (
        input: M.Selection,
      ) {
        const [owner, name] = input.repository.split("/")
        const result = yield* graphql(
          `query Detail($owner: String!, $name: String!, $number: Int!) {
          repository(owner: $owner, name: $name) { pullRequest(number: $number) { ${fields} } }
        }`,
          { owner, name, number: input.number },
          Detail,
        )
        const pr = result.repository?.pullRequest
        if (pr === undefined || pr === null) {
          return yield* new M.GitHubUnavailable({ reason: "not_found" })
        }
        return toRequest(pr)
      })
      return PullRequests.of({
        list: Effect.fn("GitHub.listPullRequests")(function* (input) {
          const cacheKey = JSON.stringify([
            transport.partition,
            input.scope,
            input.search,
            input.repository,
            input.after,
          ])
          return yield* cache.read(
            "overview",
            cacheKey,
            M.PullRequestPage,
            Effect.gen(function* () {
              const { viewer } = yield* cache.read(
                "identity",
                transport.partition,
                Viewer,
                graphql(
                  `
                    query Viewer {
                      viewer {
                        login
                        organizations(first: 100) {
                          nodes {
                            login
                          }
                          pageInfo {
                            hasNextPage
                          }
                        }
                      }
                    }
                  `,
                  {},
                  Viewer,
                ),
              )
              const owners = [
                viewer.login,
                ...viewer.organizations.nodes.map((org) => org.login),
              ]
              const query = searchQuery(input, viewer.login, owners)
              let after: string | null = null
              if (input.after !== null) {
                const cursor = yield* Schema.decodeUnknownEffect(Cursor)(
                  input.after,
                ).pipe(
                  Effect.mapError(
                    () => new M.GitHubUnavailable({ reason: "invalid_input" }),
                  ),
                )
                if (cursor.query !== query || cursor.account !== viewer.login) {
                  return yield* new M.GitHubUnavailable({
                    reason: "invalid_input",
                  })
                }
                after = cursor.after
              }
              const { search } = yield* graphql(
                `query Overview($query: String!, $after: String) {
            search(query: $query, type: ISSUE_ADVANCED, first: 30, after: $after) {
              issueCount pageInfo { hasNextPage endCursor }
              nodes { ... on PullRequest { ${fields} } }
            }
          }`,
                { query, after },
                Search,
              )
              if (
                search.pageInfo.hasNextPage &&
                search.pageInfo.endCursor === null
              ) {
                return yield* new M.GitHubUnavailable({
                  reason: "invalid_response",
                })
              }
              return {
                account: viewer.login,
                owners,
                coverageLimited: viewer.organizations.pageInfo.hasNextPage,
                searchLimited: search.issueCount > 1000,
                total: search.issueCount,
                requests: search.nodes.map(toRequest),
                next: search.pageInfo.hasNextPage
                  ? JSON.stringify({
                      query,
                      account: viewer.login,
                      after: search.pageInfo.endCursor,
                    })
                  : null,
              }
            }),
          )
        }),
        detail: Effect.fn("GitHub.pullRequestDetail")(function* (input) {
          const request = yield* readDetail(input)
          if (
            (input.head !== null && input.head !== request.head) ||
            (input.base !== null && input.base !== request.base)
          ) {
            return yield* new M.GitHubUnavailable({ reason: "changed" })
          }
          const value = yield* transport.request(
            `/repos/${input.repository}/pulls/${input.number}/files?per_page=100&page=${input.page}`,
          )
          const files = yield* Schema.decodeUnknownEffect(Files)(value).pipe(
            Effect.mapError(
              () => new M.GitHubUnavailable({ reason: "invalid_response" }),
            ),
          )
          const current = yield* readDetail(input)
          if (
            current.head !== request.head ||
            current.base !== request.base ||
            current.changedFiles !== request.changedFiles
          ) {
            return yield* new M.GitHubUnavailable({ reason: "changed" })
          }
          const expectedFiles = Math.min(
            100,
            Math.max(
              0,
              Math.min(request.changedFiles, 3000) - (input.page - 1) * 100,
            ),
          )
          if (files.length !== expectedFiles) {
            return yield* new M.GitHubUnavailable({
              reason: "invalid_response",
            })
          }
          return {
            request,
            files: files.map((file) => ({
              path: file.filename,
              previousPath: file.previous_filename ?? null,
              status: file.status,
              additions: file.additions,
              deletions: file.deletions,
              patch: file.patch ?? null,
            })),
            nextPage:
              input.page < 30 && input.page * 100 < request.changedFiles
                ? input.page + 1
                : null,
            filesLimited: request.changedFiles > 3000,
          }
        }),
      })
    }),
  )
}
