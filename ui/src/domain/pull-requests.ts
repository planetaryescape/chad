import { Schema } from "effect"

export const PullRequestScope = Schema.Literals([
  "all",
  "owned",
  "involving",
  "authored",
  "review_requested",
])
export type PullRequestScope = typeof PullRequestScope.Type
export const PullRequest = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  title: Schema.String,
  author: Schema.String,
  draft: Schema.Boolean,
  updatedAt: Schema.String,
  url: Schema.String.check(
    Schema.isPattern(
      /^https:\/\/github\.com\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+\/pull\/[1-9][0-9]*$/,
    ),
  ),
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
  nextPage: Schema.NullOr(Schema.Int),
  filesLimited: Schema.Boolean,
})
export type PullRequestDetail = typeof PullRequestDetail.Type
export const GitHubReadFailure = Schema.Literals([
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
  "dashboard_unauthorized",
])
export type GitHubReadFailure = typeof GitHubReadFailure.Type
