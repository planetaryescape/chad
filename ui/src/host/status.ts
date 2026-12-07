import type { HostStatus } from "#domain/host"
import type { Html } from "@effect/ui/html"
import { Timestamp } from "../components/timestamp.ts"
import { HostMetrics } from "./metrics.ts"
import { HostRosette } from "./rosette.ts"

export const HostStatusView = <M>(h: Html.H<M>, status: HostStatus) =>
  h.div.class("projection-content").children(
    h.section
      .class(`host-certificate overall-${status.overall}`)
      .attr("aria-label", "Host sample freshness")
      .children(
        status.latest !== null && HostRosette(h, status),
        h.div
          .class("host-facts")
          .children(
            h.h2.children("Mounted host metrics"),
            h.p
              .class(`freshness freshness-${status.freshness}`)
              .attr("role", "status")
              .children(`Freshness at last read: ${status.freshness}`),
            h.p
              .class("overall")
              .children(`Reported overall state: ${status.overall}`),
            status.dimensions.length > 0 &&
              h.dl
                .class("dimension-states")
                .children(
                  status.dimensions.map((dimension) =>
                    h.div
                      .key(dimension.id)
                      .class(`metric phase-${dimension.phase}`)
                      .children(
                        h.dt.children(dimension.id),
                        h.dd.children(dimension.phase),
                      ),
                  ),
                ),
            h.dl
              .class("host-times")
              .children(
                h.div.children(
                  h.dt.children("Server evaluated freshness at"),
                  h.dd.children(Timestamp(h, status.now)),
                ),
                status.latest !== null &&
                  h.div.children(
                    h.dt.children("Sample observed at"),
                    h.dd.children(Timestamp(h, status.latest.at)),
                  ),
                h.div.children(
                  h.dt.children("History"),
                  h.dd.children(
                    `${status.historySamples} samples over ${Math.round(status.historySpanMs / 60000)} min`,
                  ),
                ),
              ),
          ),
      ),
    status.latest === null
      ? h.p
          .class("warning")
          .attr("role", "status")
          .children("No host sample is available. Metrics are not zero.")
      : HostMetrics(h, status.latest),
  )
