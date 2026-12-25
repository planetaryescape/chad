import type { PullRequest, PullRequestPage } from "#domain/pull-requests"
import type { Html } from "@effect/ui/html"

const reviews = {
  APPROVED: "Approved",
  CHANGES_REQUESTED: "Changes requested",
  REVIEW_REQUIRED: "Review required",
}
const checks = {
  SUCCESS: "Checks passing",
  FAILURE: "Checks failing",
  ERROR: "Check error",
  EXPECTED: "Checks expected",
  PENDING: "Checks pending",
}
export const PullRequestRows = <M>(
  h: Html.H<M>,
  page: PullRequestPage,
  open: (request: PullRequest) => M,
  options?: {
    readonly activeRepository?: string
    readonly onRepositoryClick?: (repository: string) => M
  },
) => {
  const groups = new Map<string, Array<PullRequest>>()
  for (const request of page.requests) {
    const group = groups.get(request.repository) ?? []
    group.push(request)
    groups.set(request.repository, group)
  }
  return h.div.class("pull-groups").children(
    h.p
      .class("pull-coverage")
      .children(
        `${page.total} open pull requests visible to ${page.account}. `,
        "Includes bots. Results are limited by this credential's repository access.",
      ),
    page.coverageLimited &&
      h.p
        .class("warning")
        .children(
          "GitHub returned only the first 100 organisations. Ownership coverage is incomplete.",
        ),
    page.searchLimited &&
      h.p
        .class("warning")
        .children(
          "GitHub search exposes at most 1,000 matches. Narrow by repository or title to see the rest.",
        ),
    page.requests.length === 0 &&
      h.p
        .attr("role", "status")
        .children("No open pull requests match these filters."),
    [...groups].map(([repository, requests]) =>
      h.section
        .key(repository)
        .class("pull-repository")
        .attr("aria-label", repository)
        .children(
          h.h2.children(
            options?.onRepositoryClick !== undefined
              ? h.button
                  .attr("type", "button")
                  .class(
                    options.activeRepository === repository
                      ? "pull-repo-button is-active"
                      : "pull-repo-button",
                  )
                  .attr(
                    "title",
                    options.activeRepository === repository
                      ? `Clear repository filter (${repository})`
                      : `Filter by ${repository}`,
                  )
                  .on("click", options.onRepositoryClick(repository))
                  .children(repository)
              : repository,
            h.span.class("pull-count").children(String(requests.length)),
          ),
          h.ul.class("pull-rows").children(
            requests.map((request) =>
              h.li
                .key(String(request.number))
                .class("pull-row")
                .children(
                  h.div
                    .class("pull-identity")
                    .children(
                      h.button
                        .attr("type", "button")
                        .class("pull-title")
                        .on("click", open(request))
                        .children(request.title),
                      h.p
                        .class("pull-meta")
                        .children(
                          `#${request.number} by ${request.author}`,
                          request.draft &&
                            h.span.class("pull-draft").children("Draft"),
                          h.time
                            .attr("datetime", request.updatedAt)
                            .children(
                              `Updated ${request.updatedAt.slice(0, 16).replace("T", " ")} UTC`,
                            ),
                        ),
                    ),
                  h.div
                    .class("pull-statuses")
                    .children(
                      h.span
                        .class(
                          request.review === "CHANGES_REQUESTED"
                            ? "pull-status is-warning"
                            : request.review === "APPROVED"
                              ? "pull-status is-settled"
                              : "pull-status is-unknown",
                        )
                        .children(
                          request.review === null
                            ? "No review decision"
                            : reviews[request.review],
                        ),
                      h.span
                        .class(
                          request.checks === "FAILURE" ||
                            request.checks === "ERROR"
                            ? "pull-status is-warning"
                            : request.checks === "SUCCESS"
                              ? "pull-status is-settled"
                              : "pull-status is-unknown",
                        )
                        .children(
                          request.checks === null
                            ? "No checks reported"
                            : checks[request.checks],
                        ),
                    ),
                  h.div
                    .class("pull-counts")
                    .children(
                      h.span
                        .class("pull-additions")
                        .children(`+${request.additions}`),
                      h.span
                        .class("pull-deletions")
                        .children(`-${request.deletions}`),
                      h.span.children(`${request.changedFiles} files`),
                    ),
                ),
            ),
          ),
        ),
    ),
  )
}
