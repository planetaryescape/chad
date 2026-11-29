import { Option, Schema } from "effect"

const Count = Schema.NumberFromString.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
)
const Decimal = Schema.NumberFromString.check(
  Schema.isFinite(),
  Schema.isGreaterThanOrEqualTo(0),
)
const count = (text: string | undefined) =>
  Option.getOrNull(Schema.decodeUnknownOption(Count)(text))
const decimal = (text: string | undefined) =>
  Option.getOrNull(Schema.decodeUnknownOption(Decimal)(text))

export interface Meminfo {
  readonly memTotal: number | null
  readonly memAvailable: number | null
  readonly swapTotal: number | null
  readonly swapFree: number | null
}

export const parseMeminfo = (text: string): Meminfo => {
  const fields = new Map<string, number>()
  for (const line of text.split("\n")) {
    const match =
      /^(MemTotal|MemAvailable|SwapTotal|SwapFree):\s+(\d{1,19}) kB$/.exec(line)
    const value = count(match?.[2])
    if (
      match?.[1] !== undefined &&
      value !== null &&
      Number.isSafeInteger(value * 1024)
    ) {
      fields.set(match[1], value * 1024)
    }
  }
  return {
    memTotal: fields.get("MemTotal") ?? null,
    memAvailable: fields.get("MemAvailable") ?? null,
    swapTotal: fields.get("SwapTotal") ?? null,
    swapFree: fields.get("SwapFree") ?? null,
  }
}

export interface CpuTimes {
  readonly total: number
  readonly idle: number
  readonly online: number
}

export const parseCpuTimes = (text: string): CpuTimes | null => {
  const lines = text.split("\n")
  const aggregate = /^cpu\s+(.*)$/.exec(lines[0] ?? "")
  if (aggregate?.[1] === undefined) return null
  const fields = aggregate[1].trim().split(/\s+/).slice(0, 8).map(count)
  if (fields.length < 5) return null
  let total = 0
  for (const field of fields) {
    if (field === null) return null
    total += field
  }
  const idle = fields[3]
  const wait = fields[4]
  const online = lines.filter((line) => /^cpu\d+\s/.test(line)).length
  if (
    idle === null ||
    idle === undefined ||
    wait === null ||
    wait === undefined
  )
    return null
  return Number.isSafeInteger(total) && online > 0
    ? { total, idle: idle + wait, online }
    : null
}

export const parseLoad = (text: string) =>
  decimal(/^(\d+(?:\.\d+)?)\s/.exec(text)?.[1])

export interface SwapCounters {
  readonly pagesIn: number
  readonly pagesOut: number
}

export const parseVmstat = (text: string): SwapCounters | null => {
  const pagesIn = count(/^pswpin (\d+)$/m.exec(text)?.[1])
  const pagesOut = count(/^pswpout (\d+)$/m.exec(text)?.[1])
  return pagesIn === null || pagesOut === null ? null : { pagesIn, pagesOut }
}

export interface PressureLine {
  readonly some: number | null
  readonly full: number | null
}

export const parsePressure = (text: string): PressureLine => {
  const avg = (kind: "some" | "full") => {
    const value = decimal(
      new RegExp(`^${kind} avg10=(\\d+(?:\\.\\d+)?) `, "m").exec(text)?.[1],
    )
    return value !== null && value <= 100 ? value : null
  }
  return { some: avg("some"), full: avg("full") }
}
