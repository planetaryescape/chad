import type { SentryPage } from "#domain/sentry"
import type { Html } from "@effect/ui/html"
import { Timestamp } from "../components/timestamp.ts"

export const SentryAlerts = <M>(h: Html.H<M>, page: SentryPage) =>
  h.div.class("projection-content").children(
    h.p
      .class("muted")
      .children(
        "Pending means admission only. Scheduled means a native one-off timer was accepted, not that investigation started or completed.",
      ),
    h.p.children(`${page.alerts.length} admitted alerts on this page.`),
    page.alerts.length === 0 &&
      h.p
        .class("empty")
        .children(
          "No admitted alerts on this page. This is not evidence that Sentry has no issues.",
        ),
    h.div.class("record-list").children(
      page.alerts.map((alert) =>
        h.article
          .key(alert.deliveryId)
          .class("read-card")
          .children(
            h.h2.children(
              `${alert.organization}/${alert.project} issue ${alert.issueId}`,
            ),
            h.p
              .attr("role", "status")
              .children(
                alert.dispatch === "scheduled"
                  ? "Scheduled: native timer accepted"
                  : "Pending: admitted",
              ),
            h.dl
              .class("record-fields")
              .children(
                h.div.children(
                  h.dt.children("Level"),
                  h.dd.children(alert.level),
                ),
                h.div.children(
                  h.dt.children("Environment"),
                  h.dd.children(alert.environment),
                ),
                h.div.children(
                  h.dt.children("Observed at"),
                  h.dd.children(Timestamp(h, alert.observedAt)),
                ),
                h.div.children(
                  h.dt.children("Recorded alert state"),
                  h.dd.children(alert.state),
                ),
              ),
            h.details.children(
              h.summary.children("Delivery evidence"),
              h.dl
                .class("record-fields")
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
      ),
    ),
  )
