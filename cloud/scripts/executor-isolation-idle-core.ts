export interface IdleTarget {
  readonly accountId: string
  readonly databaseId: string
  readonly databaseName: string
  readonly machineId: string
}

export const idleTarget: IdleTarget = {
  accountId: "69a2bdc41aaa7858308ced04ce5bf17f",
  databaseId: "c47483f1-de8d-4236-8774-448aed2068fc",
  databaseName: "chad-prod-workspace",
  machineId: "nix-desktop",
}

export const idleAttemptSql = `SELECT state, COUNT(*) AS count
FROM execution_attempts
WHERE machine_id = 'nix-desktop'
  AND state IN ('Running', 'Interrupted')
GROUP BY state`

export const idleRequestSql = `SELECT state, COUNT(*) AS count
FROM execution_requests r
JOIN execution_sessions s ON s.session_id = r.session_id
WHERE s.machine_id = 'nix-desktop'
  AND r.state IN ('Pending', 'Claimed')
GROUP BY r.state`

export type IdleErrorReason =
  | "account_identity"
  | "database_identity"
  | "query_missing"
  | "query_failed"
  | "query_malformed"

export class IdleInspectionError extends Error {
  readonly reason: IdleErrorReason

  constructor(reason: IdleErrorReason) {
    super(reason)
    this.name = "IdleInspectionError"
    this.reason = reason
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export const assertTargetAccount = (accountId: unknown) => {
  if (accountId !== idleTarget.accountId) {
    throw new IdleInspectionError("account_identity")
  }
}

export const assertTargetDatabase = (database: unknown) => {
  if (
    !isRecord(database) ||
    database["uuid"] !== idleTarget.databaseId ||
    database["name"] !== idleTarget.databaseName
  ) {
    throw new IdleInspectionError("database_identity")
  }
}

export interface CountRow {
  readonly state: string
  readonly count: number
}

const parseQueryRows = (
  response: unknown,
  expectedStates: ReadonlyArray<string>,
): ReadonlyArray<CountRow> => {
  if (!isRecord(response)) {
    throw new IdleInspectionError("query_missing")
  }
  const results = response["result"]
  if (!Array.isArray(results)) {
    throw new IdleInspectionError("query_missing")
  }
  if (results.length !== 1) {
    throw new IdleInspectionError("query_missing")
  }
  const item = results[0]
  if (!isRecord(item)) {
    throw new IdleInspectionError("query_malformed")
  }
  if (item["success"] !== true) {
    throw new IdleInspectionError("query_failed")
  }
  const rows = item["results"]
  if (!Array.isArray(rows)) {
    throw new IdleInspectionError("query_malformed")
  }
  const seen = new Set<string>()
  return rows.map((row) => {
    if (
      !isRecord(row) ||
      typeof row["state"] !== "string" ||
      !expectedStates.includes(row["state"]) ||
      seen.has(row["state"]) ||
      typeof row["count"] !== "number" ||
      !Number.isInteger(row["count"]) ||
      row["count"] < 0
    ) {
      throw new IdleInspectionError("query_malformed")
    }
    seen.add(row["state"])
    return { state: row["state"], count: row["count"] }
  })
}

export const parseIdleReport = (
  attemptsResponse: unknown,
  requestsResponse: unknown,
) => {
  const attemptCounts = parseQueryRows(attemptsResponse, [
    "Running",
    "Interrupted",
  ])
  const requestCounts = parseQueryRows(requestsResponse, ["Pending", "Claimed"])
  const activeAttempts = attemptCounts.reduce(
    (total, row) => total + row.count,
    0,
  )
  const activeRequests = requestCounts.reduce(
    (total, row) => total + row.count,
    0,
  )
  return {
    machineId: idleTarget.machineId,
    activeAttempts,
    activeRequests,
    attemptCounts,
    requestCounts,
    idle: activeAttempts === 0 && activeRequests === 0,
  }
}
