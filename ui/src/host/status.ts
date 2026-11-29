import type { HostStatus } from "#domain/host"
import type { Html } from "@effect/ui/html"
import { Timestamp } from "../components/timestamp.ts"
import { HostMetrics } from "./metrics.ts"

export const HostStatusView = <M>(h: Html.H<M>, status: HostStatus) =>
  h.div.class("projection-content").children(
    h.section
      .class("read-card")
      .attr("aria-label", "Host sample freshness")
      .children(
        h.h2.children("Mounted host metrics"),
        h.p
          .attr("role", "status")
          .children(`Freshness at last read: ${status.freshness}`),
        h.p.children(`Reported overall state: ${status.overall}`),
        h.p.children(
          "Server evaluated freshness at ",
          Timestamp(h, status.now),
        ),
        h.p
          .class("muted")
          .children(
            "Scope: mounted host metrics and the configured data volume. Container-local counters are not substituted for host observations.",
          ),
        h.p
          .class("muted")
          .children(
            "This is a saved read, not a live stream. Refresh to check again.",
          ),
        status.latest !== null &&
          h.p.children("Sample observed at ", Timestamp(h, status.latest.at)),
        status.dimensions.length > 0 &&
          h.dl
            .class("dimension-states")
            .children(
              status.dimensions.map((dimension) =>
                h.div
                  .key(dimension.id)
                  .class("metric")
                  .children(
                    h.dt.children(dimension.id),
                    h.dd.children(dimension.phase),
                  ),
              ),
            ),
        h.p
          .class("muted")
          .children(
            `${status.historySamples} retained samples spanning ${(status.historySpanMs / 1000).toFixed(0)} seconds.`,
          ),
      ),
    status.latest === null
      ? h.p
          .class("warning")
          .attr("role", "status")
          .children("No host sample is available. Metrics are not zero.")
      : HostMetrics(h, status.latest),
  )
