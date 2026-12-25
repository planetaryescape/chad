import type { MemorySnapshot } from "#domain/memory"
import type { Html } from "@effect/ui/html"
import { Timestamp } from "../components/timestamp.ts"

const collectWarnings = (snapshot: MemorySnapshot): ReadonlyArray<string> => {
  const warnings: Array<string> = []
  const { health } = snapshot
  if (snapshot.freshness === "stale") {
    warnings.push(
      "Snapshot is stale — waiting for fresh sync from the memory daemon.",
    )
  }
  if (!health.ready) {
    warnings.push("Memory daemon reports not ready.")
  }
  if (!health.llmConfigured) {
    warnings.push(
      "LLM is not configured — extraction and mental model refreshes are paused.",
    )
  }
  if (health.failedChunks > 0) {
    warnings.push(
      `${health.failedChunks} failed ${health.failedChunks === 1 ? "chunk" : "chunks"} awaiting attention.`,
    )
  }
  if (health.failedRefreshes > 0) {
    warnings.push(
      `${health.failedRefreshes} failed mental model ${health.failedRefreshes === 1 ? "refresh" : "refreshes"}.`,
    )
  }
  for (const note of health.attention) {
    warnings.push(note)
  }
  for (const retry of health.llmRetrying) {
    warnings.push(
      `${retry.caller} retrying (${retry.attempts} ${retry.attempts === 1 ? "attempt" : "attempts"}): ${retry.error}`,
    )
  }
  return warnings
}

export const MemoryHealthBanner = <M>(
  h: Html.H<M>,
  snapshot: MemorySnapshot,
) => {
  const { health, counts } = snapshot
  const hasBannerWarning =
    snapshot.freshness === "stale" ||
    !health.ready ||
    health.failedChunks > 0 ||
    health.failedRefreshes > 0 ||
    health.llmRetrying.length > 0 ||
    health.attention.length > 0
  const warnings = hasBannerWarning ? collectWarnings(snapshot) : []
  const failedResults = snapshot.recentResults.filter(
    (entry) => entry.status === "failed",
  )

  return h.div
    .class("memory-health")
    .attr("aria-label", "Memory health")
    .children(
      h.div
        .class("memory-health-strip")
        .children(
          h.span
            .class(
              snapshot.freshness === "fresh"
                ? "memory-freshness is-fresh"
                : "memory-freshness is-stale",
            )
            .children(snapshot.freshness === "fresh" ? "Fresh" : "Stale"),
          h.span
            .class("memory-health-item")
            .children("Synced ", Timestamp(h, snapshot.syncedAt)),
          health.version !== "" &&
            h.span
              .class("memory-health-item memory-version")
              .children(`Asphodel ${health.version}`),
          h.span
            .class(
              health.queued > 0
                ? "memory-health-pill is-active"
                : "memory-health-item",
            )
            .children(`${health.queued} queued`),
          snapshot.pendingCommands.length > 0 &&
            h.span
              .class("memory-health-pill is-pending")
              .children(`${snapshot.pendingCommands.length} pending`),
          h.span
            .class("memory-health-summary")
            .children(
              `${counts.kept} kept · ${counts.documents} ${counts.documents === 1 ? "doc" : "docs"} · ${counts.turns} ${counts.turns === 1 ? "turn" : "turns"}`,
            ),
        ),
      warnings.length > 0 &&
        h.div
          .class("warning memory-health-warning")
          .attr("role", "alert")
          .children(
            h.strong.children("Memory attention required"),
            h.ul.children(
              warnings.map((message, index) =>
                h.li.key(`warn-${index}`).children(message),
              ),
            ),
          ),
      failedResults.length > 0 &&
        h.div
          .class("warning memory-health-warning")
          .attr("role", "alert")
          .children(
            h.strong.children("Recent command failure"),
            h.ul.children(
              failedResults
                .slice(0, 3)
                .map((entry) =>
                  h.li
                    .key(entry.id)
                    .children(entry.error ?? `Command ${entry.id} failed.`),
                ),
            ),
          ),
    )
}
