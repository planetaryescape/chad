import type { SentryAlert } from "#domain/sentry"
import type { Html } from "@effect/ui/html"
import { Collapsible } from "@effect/ui-kit"
import { Timestamp } from "../components/timestamp.ts"

const sentryIssueUrl = (alert: SentryAlert) =>
  `https://sentry.io/organizations/${encodeURIComponent(alert.organization)}/issues/${encodeURIComponent(alert.issueId)}/`

export const SentryAlerts = <M>(
  h: Html.H<M>,
  options: {
    readonly alerts: ReadonlyArray<SentryAlert>
    readonly hasFilters: boolean
    readonly activeProject: string
    readonly activeEnvironment: string
    readonly activeLevel: string
    readonly expanded: ReadonlyArray<string>
    readonly onProjectClick: (project: string) => M
    readonly onEnvironmentClick: (environment: string) => M
    readonly onLevelClick: (level: string) => M
    readonly onToggleEvidence: (deliveryId: string) => M
  },
) =>
  h.div.class("projection-content").children(
    options.alerts.length === 0
      ? h.p
          .class("empty sentry-empty")
          .children(
            options.hasFilters
              ? "No Sentry alerts match these filters."
              : "No alerts on this page.",
          )
      : h.div.class("sentry-feed").children(
          options.alerts.map((alert) => {
            const isOpen = options.expanded.includes(alert.deliveryId)
            const levelKey = alert.level === "fatal" ? "error" : alert.level
            return h.article
              .key(alert.deliveryId)
              .class(
                `sentry-row level-${alert.level} dispatch-${alert.dispatch}`,
              )
              .children(
                Collapsible(h, {
                  key: `evidence-${alert.deliveryId}`,
                  props: { open: isOpen },
                  onEmit: {
                    Toggled: () => options.onToggleEvidence(alert.deliveryId),
                    Settled: () => undefined,
                  },
                  view: (collapsible) =>
                    collapsible.root(h.div.class("sentry-row-inner")).children(
                      h.div.class("sentry-row-main").children(
                        h.button
                          .attr("type", "button")
                          .class(
                            options.activeLevel === levelKey
                              ? `sentry-level is-${alert.level} is-active`
                              : `sentry-level is-${alert.level}`,
                          )
                          .attr(
                            "title",
                            options.activeLevel === levelKey
                              ? `Clear level filter (${alert.level})`
                              : `Filter by ${alert.level} alerts`,
                          )
                          .on("click", options.onLevelClick(levelKey))
                          .children(alert.level),
                        h.div.class("sentry-identity").children(
                          h.span
                            .class("sentry-org")
                            .children(`${alert.organization} /`),
                          h.button
                            .attr("type", "button")
                            .class(
                              options.activeProject === alert.project
                                ? "sentry-project is-active"
                                : "sentry-project",
                            )
                            .attr(
                              "title",
                              options.activeProject === alert.project
                                ? `Clear project filter (${alert.project})`
                                : `Filter by ${alert.project}`,
                            )
                            .on("click", options.onProjectClick(alert.project))
                            .children(alert.project),
                          h.a
                            .class("sentry-issue")
                            .attr("href", sentryIssueUrl(alert))
                            .attr("target", "_blank")
                            .attr("rel", "noopener noreferrer")
                            .attr(
                              "title",
                              `Open issue ${alert.issueId} in Sentry`,
                            )
                            .children(`#${alert.issueId}`),
                        ),
                        h.div.class("sentry-tags").children(
                          h.button
                            .attr("type", "button")
                            .class(
                              options.activeEnvironment === alert.environment
                                ? "sentry-env is-active"
                                : "sentry-env",
                            )
                            .attr(
                              "title",
                              options.activeEnvironment === alert.environment
                                ? `Clear environment filter (${alert.environment})`
                                : `Filter by ${alert.environment}`,
                            )
                            .on(
                              "click",
                              options.onEnvironmentClick(alert.environment),
                            )
                            .children(alert.environment),
                          h.span
                            .class(`sentry-dispatch is-${alert.dispatch}`)
                            .attr("role", "status")
                            .children(
                              alert.dispatch === "scheduled"
                                ? "Scheduled: native timer accepted"
                                : "Pending: admitted",
                            ),
                          h.span.class("sentry-state").children(alert.state),
                        ),
                        h.div
                          .class("sentry-trailing")
                          .children(
                            h.span
                              .class("sentry-time")
                              .children(Timestamp(h, alert.observedAt)),
                            collapsible
                              .trigger(
                                h.button.class("sentry-evidence-trigger"),
                              )
                              .children(isOpen ? "Hide evidence" : "Evidence"),
                          ),
                      ),
                      collapsible
                        .panel(h.div.class("sentry-evidence-panel"))
                        ?.children(
                          h.dl
                            .class("sentry-evidence-grid")
                            .children(
                              h.div.children(
                                h.dt.children("Delivery"),
                                h.dd.children(alert.deliveryId),
                              ),
                              h.div.children(
                                h.dt.children("Fingerprint"),
                                h.dd.children(alert.fingerprint),
                              ),
                              h.div.children(
                                h.dt.children("Project ID"),
                                h.dd.children(alert.projectId),
                              ),
                              h.div.children(
                                h.dt.children("Event ID"),
                                h.dd.children(alert.eventId),
                              ),
                              h.div.children(
                                h.dt.children("Source"),
                                h.dd.children(alert.source),
                              ),
                            ),
                        ),
                    ),
                }),
              )
          }),
        ),
  )
