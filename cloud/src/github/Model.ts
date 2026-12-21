import { Schema } from "effect"

export const Scope = Schema.Literals([
  "all",
  "owned",
  "involving",
  "authored",
  "review_requested",
])
export type Scope = typeof Scope.Type

export const Repository = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9_-]+\/(?!\.{1,2}$)[a-zA-Z0-9_.-]+$/),
  Schema.isMaxLength(240),
)
export const Number = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 2147483647 }),
)
export const PageNumber = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 30 }),
)
export const PullRequest = Schema.Struct({
  repository: Repository,
  number: Number,
  title: Schema.String,
  author: Schema.String,
  draft: Schema.Boolean,
  updatedAt: Schema.String,
  url: Schema.String,
  review: Schema.NullOr(
    Schema.Literals(["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"]),
  ),
  checks: Schema.NullOr(
    Schema.Literals(["SUCCESS", "FAILURE", "ERROR", "EXPECTED", "PENDING"]),
  ),
  additions: Schema.Int,
  deletions: Schema.Int,
  changedFiles: Schema.Int,
  head: Schema.String,
  base: Schema.String,
})
export type PullRequest = typeof PullRequest.Type
export const ListInput = Schema.Struct({
  scope: Scope,
  after: Schema.NullOr(Schema.String.check(Schema.isMaxLength(4096))),
  repository: Schema.NullOr(Repository),
  search: Schema.String.check(Schema.isMaxLength(120)),
})
export type ListInput = typeof ListInput.Type
export const PullRequestPage = Schema.Struct({
  account: Schema.String,
  owners: Schema.Array(Schema.String),
  coverageLimited: Schema.Boolean,
  searchLimited: Schema.Boolean,
  total: Schema.Int,
  requests: Schema.Array(PullRequest),
  next: Schema.NullOr(Schema.String),
})
export type PullRequestPage = typeof PullRequestPage.Type
export const Selection = Schema.Struct({
  repository: Repository,
  number: Number,
  page: PageNumber,
  head: Schema.NullOr(
    Schema.String.check(Schema.isPattern(/^[a-f0-9]{40,64}$/)),
  ),
  base: Schema.NullOr(
    Schema.String.check(Schema.isPattern(/^[a-f0-9]{40,64}$/)),
  ),
})
export type Selection = typeof Selection.Type
export const FileChange = Schema.Struct({
  path: Schema.String,
  previousPath: Schema.NullOr(Schema.String),
  status: Schema.Literals([
    "added",
    "removed",
    "modified",
    "renamed",
    "copied",
    "changed",
    "unchanged",
  ]),
  additions: Schema.Int,
  deletions: Schema.Int,
  patch: Schema.NullOr(Schema.String),
})
export type FileChange = typeof FileChange.Type
export const PullRequestDetail = Schema.Struct({
  request: PullRequest,
  files: Schema.Array(FileChange),
  nextPage: Schema.NullOr(PageNumber),
  filesLimited: Schema.Boolean,
})
export type PullRequestDetail = typeof PullRequestDetail.Type
export class GitHubUnavailable extends Schema.TaggedError<GitHubUnavailable>()(
  "GitHubUnavailable",
  {
    reason: Schema.Literals([
      "not_configured",
      "unauthorized",
      "forbidden",
      "rate_limited",
      "unavailable",
      "upstream_error",
      "invalid_response",
      "invalid_input",
      "not_found",
      "too_large",
      "changed",
    ]),
  },
) {}
