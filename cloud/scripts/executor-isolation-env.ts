import { unsafeEnvironmentKeys } from "./executor-isolation-config.ts"

export interface EnvEntry {
  readonly key: string
  readonly value: string
}

export class EnvFileError extends Error {
  readonly reason:
    | "invalid_key"
    | "missing_equals"
    | "crlf_value"
    | "nul_value"
    | "duplicate_key"
    | "unsafe_environment"

  constructor(
    reason:
      | "invalid_key"
      | "missing_equals"
      | "crlf_value"
      | "nul_value"
      | "duplicate_key"
      | "unsafe_environment",
  ) {
    super(reason)
    this.name = "EnvFileError"
    this.reason = reason
  }
}

const keyPattern = /^[A-Za-z_][A-Za-z0-9_]*$/

const validateEntry = (entry: EnvEntry) => {
  if (!keyPattern.test(entry.key)) throw new EnvFileError("invalid_key")
  if (entry.value.includes("\r") || entry.value.includes("\n")) {
    throw new EnvFileError("crlf_value")
  }
  if (entry.value.includes("\u0000")) throw new EnvFileError("nul_value")
}

export const parseInspectEnv = (
  lines: ReadonlyArray<string>,
): ReadonlyArray<EnvEntry> => {
  const entries: Array<EnvEntry> = []
  const seen = new Set<string>()
  for (const line of lines) {
    const index = line.indexOf("=")
    if (index <= 0) throw new EnvFileError("missing_equals")
    const entry = { key: line.slice(0, index), value: line.slice(index + 1) }
    validateEntry(entry)
    if (seen.has(entry.key)) throw new EnvFileError("duplicate_key")
    seen.add(entry.key)
    entries.push(entry)
  }
  return entries
}

export const unsafeEnvKeys = (entries: ReadonlyArray<EnvEntry>) =>
  unsafeEnvironmentKeys.filter((key) =>
    entries.some((entry) => entry.key === key && entry.value.length > 0),
  )

export const encodeEnvFile = (
  entries: ReadonlyArray<EnvEntry>,
  overrides: ReadonlyArray<EnvEntry> = [],
): string => {
  const byKey = new Map<string, string>()
  for (const entry of entries) {
    validateEntry(entry)
    byKey.set(entry.key, entry.value)
  }
  for (const entry of overrides) {
    validateEntry(entry)
    byKey.set(entry.key, entry.value)
  }
  const lines = [...byKey.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}=${value}`)
  return `${lines.join("\n")}\n`
}

export const assertSafeEnvironment = ({
  entries,
  allowPredicateReport,
}: {
  readonly entries: ReadonlyArray<EnvEntry>
  readonly allowPredicateReport?: boolean
}): ReadonlyArray<string> => {
  const unsafe = unsafeEnvKeys(entries)
  if (unsafe.length > 0 && allowPredicateReport !== true) {
    throw new EnvFileError("unsafe_environment")
  }
  return unsafe
}
