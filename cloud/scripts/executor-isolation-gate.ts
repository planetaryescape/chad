const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export interface GuardMarker {
  readonly version: 2
  readonly netnsInode: string
  readonly pid1StartTicks: string
  readonly bootId: string
}

export interface GateIdentity {
  readonly netnsInode: string
  readonly pid1StartTicks: string
  readonly bootId: string
}

const bootIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export const parseBootId = (text: string) => {
  const bootId = text.trim()
  if (!bootIdPattern.test(bootId)) throw new GateError("identity_mismatch")
  return bootId
}

export class GateError extends Error {
  readonly reason:
    | "marker_missing"
    | "marker_invalid"
    | "identity_mismatch"
    | "timeout"
    | "process_failed"
    | "unsafe_environment"

  constructor(
    reason:
      | "marker_missing"
      | "marker_invalid"
      | "identity_mismatch"
      | "timeout"
      | "process_failed"
      | "unsafe_environment",
  ) {
    super(reason)
    this.name = "GateError"
    this.reason = reason
  }
}

export const makeGuardMarker = (identity: GateIdentity): GuardMarker => ({
  version: 2,
  netnsInode: identity.netnsInode,
  pid1StartTicks: identity.pid1StartTicks,
  bootId: identity.bootId,
})

export const markerMatches = (marker: GuardMarker, identity: GateIdentity) =>
  marker.version === 2 &&
  marker.netnsInode === identity.netnsInode &&
  marker.pid1StartTicks === identity.pid1StartTicks &&
  marker.bootId === identity.bootId

export const parseGuardMarker = (text: string): GuardMarker => {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new GateError("marker_invalid")
  }
  if (!isRecord(value)) {
    throw new GateError("marker_invalid")
  }
  const record = value
  if (
    Object.keys(record).some(
      (key) =>
        !["version", "netnsInode", "pid1StartTicks", "bootId"].includes(key),
    ) ||
    record["version"] !== 2 ||
    typeof record["netnsInode"] !== "string" ||
    record["netnsInode"].length < 3 ||
    typeof record["pid1StartTicks"] !== "string" ||
    !/^[0-9]+$/.test(record["pid1StartTicks"]) ||
    typeof record["bootId"] !== "string" ||
    !bootIdPattern.test(record["bootId"])
  ) {
    throw new GateError("marker_invalid")
  }
  return {
    version: 2,
    netnsInode: record["netnsInode"],
    pid1StartTicks: record["pid1StartTicks"],
    bootId: record["bootId"],
  }
}

export const pid1StartTicksFromStat = (stat: string) => {
  const close = stat.lastIndexOf(")")
  if (close < 0) return undefined
  const fields = stat
    .slice(close + 2)
    .trim()
    .split(/\s+/)
  const value = fields[19]
  return value !== undefined && /^[0-9]+$/.test(value) ? value : undefined
}

export const currentGateIdentity = (options: {
  readonly readLink: (path: string) => string
  readonly readText: (path: string) => string
}): GateIdentity => {
  let netns: string
  try {
    netns = options.readLink("/proc/self/ns/net")
  } catch {
    throw new GateError("identity_mismatch")
  }
  const inode = netns.match(/^net:\[([0-9]+)\]$/)
  if (inode?.[1] === undefined) throw new GateError("identity_mismatch")
  let stat: string
  try {
    stat = options.readText("/proc/1/stat")
  } catch {
    throw new GateError("identity_mismatch")
  }
  const ticks = pid1StartTicksFromStat(stat)
  if (ticks === undefined) throw new GateError("identity_mismatch")
  let bootText: string
  try {
    bootText = options.readText("/proc/sys/kernel/random/boot_id")
  } catch {
    throw new GateError("identity_mismatch")
  }
  return {
    netnsInode: inode[1],
    pid1StartTicks: ticks,
    bootId: parseBootId(bootText),
  }
}

export const waitForGuard = async (options: {
  readonly markerPath: string
  readonly timeoutMs?: number
  readonly intervalMs?: number
  readonly readMarker: (path: string) => string
  readonly identity: GateIdentity
  readonly now: () => number
  readonly sleep: (durationMs: number) => Promise<void>
}): Promise<GateIdentity> => {
  const timeoutMs = options.timeoutMs ?? 30_000
  const intervalMs = options.intervalMs ?? 100
  if (timeoutMs <= 0 || intervalMs <= 0) {
    throw new GateError("marker_invalid")
  }
  const deadline = options.now() + timeoutMs
  let lastReason: GateError["reason"] = "marker_missing"
  const maxAttempts = Math.max(1, Math.ceil(timeoutMs / intervalMs) + 1)
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let text: string | undefined
    try {
      text = options.readMarker(options.markerPath)
    } catch {
      text = undefined
    }
    if (text !== undefined) {
      try {
        const decoded = parseGuardMarker(text)
        if (markerMatches(decoded, options.identity)) {
          return options.identity
        }
        lastReason = "identity_mismatch"
      } catch {
        lastReason = "marker_invalid"
      }
    } else {
      lastReason = "marker_missing"
    }
    const now = options.now()
    if (now >= deadline) break
    await options.sleep(Math.min(intervalMs, deadline - now))
  }
  throw new GateError(lastReason === "marker_missing" ? "timeout" : lastReason)
}
