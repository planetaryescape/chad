import type { GitHubReadFailure } from "#domain/pull-requests"
import type { Html } from "@effect/ui/html"
import { Cause, Option } from "effect"

const messages: Record<GitHubReadFailure, string> = {
  not_configured:
    "Connect a read-only GitHub credential on the server to see open pull requests. Nothing is stored in this browser.",
  unauthorized:
    "The GitHub credential was rejected. Reauthorize it on the server, then refresh.",
  forbidden:
    "GitHub denied this read. Check repository access and organisation SSO authorization.",
  rate_limited:
    "GitHub's read limit was reached. Wait before refreshing; automatic retries are not running.",
  unavailable: "GitHub could not be reached. Refresh to try another read.",
  upstream_error:
    "GitHub returned a server error. Refresh to try another read.",
  invalid_response:
    "GitHub returned an unexpected response. No empty result was substituted.",
  invalid_input:
    "These filters or this page cursor are no longer valid. Return to the first page.",
  not_found:
    "This pull request is unavailable to the configured GitHub account.",
  too_large:
    "This change exceeds the safe preview size. Open the pull request on GitHub.",
  changed:
    "The pull request changed while it was being read. Return to the overview and refresh before reading this diff.",
  dashboard_unauthorized:
    "Access to this private dashboard was refused. Check your tailnet connection.",
}
export const PullRequestFailure = <M>(
  h: Html.H<M>,
  cause: Cause.Cause<GitHubReadFailure>,
  stale = false,
) => {
  const reason = Option.getOrElse(
    Cause.findErrorOption(cause),
    (): GitHubReadFailure => "unavailable",
  )
  return h.div
    .class("read-failure")
    .children(
      h.h2.children(
        reason === "not_configured"
          ? "Connect GitHub"
          : "Pull requests unavailable",
      ),
      h.p.attr("role", "alert").children(messages[reason]),
      stale &&
        h.p
          .class("warning")
          .children(
            "Last successful read retained below. These results are stale.",
          ),
    )
}
