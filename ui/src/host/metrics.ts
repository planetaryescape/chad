import type { HostSignal, HostSnapshot } from "#domain/host"
import type { Html } from "@effect/ui/html"

const bytes = (value: number) => {
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GiB`
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(2)} MiB`
  if (value >= 1024) return `${(value / 1024).toFixed(2)} KiB`
  return `${value} B`
}
const ratio = (value: number) => `${(value * 100).toFixed(1)}%`
const pressure = (value: number) => `${value.toFixed(2)}%`
const pages = (value: number) => `${value.toFixed(2)} pages/s`

const Metric = <M>(
  h: Html.H<M>,
  label: string,
  signal: HostSignal,
  format: (value: number) => string = String,
) =>
  h.div
    .class("metric")
    .children(
      h.dt.children(label),
      h.dd.children(
        signal._tag === "Available"
          ? format(signal.value)
          : `Unavailable: ${signal.reason}`,
      ),
    )

export const HostMetrics = <M>(h: Html.H<M>, snapshot: HostSnapshot) =>
  h.div.class("metrics-grid").children(
    h.section
      .class("read-card")
      .attr("aria-label", "Memory")
      .children(
        h.h2.children("Memory"),
        h.dl.children(
          Metric(h, "Total memory", snapshot.memory.totalBytes, bytes),
          Metric(h, "Available memory", snapshot.memory.availableBytes, bytes),
          Metric(
            h,
            "Available memory ratio",
            snapshot.memory.availableRatio,
            ratio,
          ),
        ),
      ),
    h.section
      .class("read-card")
      .attr("aria-label", "CPU and load")
      .children(
        h.h2.children("CPU and load"),
        h.dl.children(
          Metric(h, "CPU usage", snapshot.cpu.usageRatio, ratio),
          Metric(h, "Online CPUs", snapshot.cpu.onlineCpus),
          Metric(
            h,
            "Normalized load per online CPU",
            snapshot.cpu.normalizedLoad,
            (value) => value.toFixed(2),
          ),
        ),
      ),
    h.section
      .class("read-card")
      .attr("aria-label", "Swap")
      .children(
        h.h2.children("Swap"),
        h.dl.children(
          Metric(h, "Total swap", snapshot.swap.totalBytes, bytes),
          Metric(h, "Swap used ratio", snapshot.swap.usedRatio, ratio),
          Metric(h, "Swap in", snapshot.swap.inPagesPerSecond, pages),
          Metric(h, "Swap out", snapshot.swap.outPagesPerSecond, pages),
        ),
      ),
    h.section
      .class("read-card")
      .attr("aria-label", "Pressure")
      .children(
        h.h2.children("Pressure"),
        h.p
          .class("muted")
          .children("PSI avg10 percentages from the mounted host counters."),
        h.dl.children(
          Metric(h, "CPU some", snapshot.pressure.cpuSome, pressure),
          Metric(h, "Memory some", snapshot.pressure.memorySome, pressure),
          Metric(h, "Memory full", snapshot.pressure.memoryFull, pressure),
          Metric(h, "I/O some", snapshot.pressure.ioSome, pressure),
          Metric(h, "I/O full", snapshot.pressure.ioFull, pressure),
        ),
      ),
    h.section
      .class("read-card")
      .attr("aria-label", "Data volume")
      .children(
        h.h2.children("Data volume"),
        h.dl.children(
          Metric(h, "Total data volume", snapshot.dataVolume.totalBytes, bytes),
          Metric(
            h,
            "Available data volume",
            snapshot.dataVolume.availableBytes,
            bytes,
          ),
          Metric(
            h,
            "Data volume used ratio",
            snapshot.dataVolume.usedRatio,
            ratio,
          ),
        ),
      ),
  )
