import type { HostSignal, HostStatus } from "#domain/host"
import type { Html } from "@effect/ui/html"

type Dimension = HostStatus["dimensions"][number]["id"]
type Phase = HostStatus["dimensions"][number]["phase"]

interface Ring {
  readonly id: Dimension
  readonly label: string
  readonly reading: number | null
  readonly text: string
}

const SIZE = 300
const CENTER = SIZE / 2
const STRANDS = 3
const STEPS = 480

const percent = (value: number) => `${(value * 100).toFixed(1)}%`

const fromSignal = (
  signal: HostSignal,
  toReading: (value: number) => number,
  format: (value: number) => string,
) =>
  signal._tag === "Available"
    ? {
        reading: Math.min(1, Math.max(0, toReading(signal.value))),
        text: format(signal.value),
      }
    : { reading: null, text: `Unavailable: ${signal.reason}` }

export const rings = (status: HostStatus): ReadonlyArray<Ring> => {
  const latest = status.latest
  if (latest === null) return []
  return [
    {
      id: "memory",
      label: "Memory in use",
      ...fromSignal(
        latest.memory.availableRatio,
        (value) => 1 - value,
        (value) => percent(1 - value),
      ),
    },
    {
      id: "cpu",
      label: "CPU usage",
      ...fromSignal(latest.cpu.usageRatio, (value) => value, percent),
    },
    {
      id: "swap",
      label: "Swap used",
      ...fromSignal(latest.swap.usedRatio, (value) => value, percent),
    },
    {
      id: "io",
      label: "I/O pressure",
      ...fromSignal(
        latest.pressure.ioSome,
        (value) => value / 25,
        (value) => `${value.toFixed(2)}%`,
      ),
    },
    {
      id: "dataVolume",
      label: "Data volume used",
      ...fromSignal(latest.dataVolume.usedRatio, (value) => value, percent),
    },
  ]
}

const strand = (
  radius: number,
  lobes: number,
  amplitude: number,
  phase: number,
) => {
  const points: Array<string> = []
  for (let step = 0; step <= STEPS; step++) {
    const theta = (step / STEPS) * Math.PI * 2
    const r =
      radius +
      amplitude * Math.sin(lobes * theta + phase) +
      amplitude * 0.35 * Math.sin((lobes / 2) * theta - phase)
    const x = CENTER + r * Math.cos(theta)
    const y = CENTER + r * Math.sin(theta)
    points.push(`${step === 0 ? "M" : "L"}${x.toFixed(2)} ${y.toFixed(2)}`)
  }
  return `${points.join("")}Z`
}

const phaseOf = (status: HostStatus, id: Dimension): Phase =>
  status.dimensions.find((dimension) => dimension.id === id)?.phase ?? "unknown"

const INK = "#15201b"
const PLATE = "#1b5560"
const SEAL = "#a3311a"
const MUTED = "#4a5952"

const circle = (radius: number, attrs: string) =>
  `<circle cx="${CENTER}" cy="${CENTER}" r="${radius}" fill="none" ${attrs}/>`

const ringMarkup = (status: HostStatus, ring: Ring, index: number) => {
  const radius = 42 + index * 22
  const lobes = 14 + index * 6
  if (ring.reading === null) {
    return circle(
      radius,
      `stroke="${MUTED}" stroke-width="0.8" stroke-dasharray="2 4"`,
    )
  }
  const phase = phaseOf(status, ring.id)
  const amplitude = 1.2 + ring.reading * 7.5
  const colors =
    phase === "pressure"
      ? [SEAL, SEAL, SEAL]
      : phase === "unknown"
        ? [MUTED, MUTED, MUTED]
        : [PLATE, INK, PLATE]
  return Array.from({ length: STRANDS }, (_, strandIndex) => {
    const d = strand(
      radius,
      lobes,
      amplitude,
      (strandIndex * Math.PI * 2) / (STRANDS * lobes) + strandIndex,
    )
    return `<path d="${d}" fill="none" stroke="${colors[strandIndex]}" stroke-width="${phase === "pressure" ? 0.8 : 0.55}" stroke-opacity="${strandIndex === 1 ? 0.7 : 1}" pathLength="1" style="animation-delay:${index * 140}ms"/>`
  }).join("")
}

export const rosetteSvg = (status: HostStatus) => {
  const body = rings(status)
    .map((ring, index) => ringMarkup(status, ring, index))
    .join("")
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${SIZE} ${SIZE}"><style>path{stroke-dasharray:1;animation:e 1400ms cubic-bezier(.16,1,.3,1) both}@keyframes e{from{stroke-dashoffset:1}}@media (prefers-reduced-motion:reduce){path{animation:none}}</style>${circle(CENTER - 4, `stroke="${INK}" stroke-width="0.6"`)}${circle(CENTER - 9, `stroke="${INK}" stroke-width="0.6"`)}${body}</svg>`
}

export const HostRosette = <M>(h: Html.H<M>, status: HostStatus) => {
  const all = rings(status)
  return h.figure.class("rosette").children(
    h.div
      .class("rosette-plate")
      .children(
        h.img
          .attr(
            "src",
            `data:image/svg+xml,${encodeURIComponent(rosetteSvg(status))}`,
          )
          .attr(
            "alt",
            `Host rosette, overall ${status.overall}: ${all
              .map((ring) => `${ring.label} ${ring.text}`)
              .join(", ")}`,
          ),
        h.span
          .class("rosette-state")
          .attr("aria-hidden", "true")
          .children(status.overall),
      ),
    h.figcaption.children(
      h.ol.class("rosette-key").children(
        all.map((ring) =>
          h.li
            .key(ring.id)
            .class(
              ring.reading === null
                ? "unavailable"
                : `phase-${phaseOf(status, ring.id)}`,
            )
            .children(
              h.span.class("rosette-label").children(ring.label),
              h.span.class("rosette-value").children(ring.text),
            ),
        ),
      ),
    ),
  )
}
