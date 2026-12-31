import { Schema } from "effect"

/** Safe registry projection; approval and reported readiness are separate. */
export const Machine = Schema.Struct({
  machineId: Schema.String,
  name: Schema.String,
  role: Schema.optionalKey(Schema.Literals(["Executor", "Connector"])),
  capabilities: Schema.Array(Schema.String),
  readyCapabilities: Schema.Array(Schema.String),
  incarnationId: Schema.NullOr(Schema.String),
  revoked: Schema.Boolean,
  draining: Schema.Boolean,
  presence: Schema.Literals(["Connected", "ContactLost"]),
  lastSeenAt: Schema.Number,
  revision: Schema.Natural,
})
export type Machine = typeof Machine.Type

/** One cursor page from the authoritative cloud registry. */
export const MachinePage = Schema.Struct({
  machines: Schema.Array(Machine),
  next: Schema.NullOr(Schema.String),
})

export const ConnectorScope = Schema.Struct({
  workspaceId: Schema.NonEmptyString,
  connectionId: Schema.NonEmptyString,
  ownershipGeneration: Schema.Int.check(Schema.isGreaterThan(0)),
})
/** Pair review never contains the worker's private collection credential. */
export const PairDetail = Schema.Struct({
  id: Schema.String,
  code: Schema.String.check(Schema.isPattern(/^[0-9A-F]{8}$/)),
  name: Schema.String,
  machineId: Schema.String,
  capabilities: Schema.Array(Schema.String),
  approvedCapabilities: Schema.Array(Schema.String),
  connector: Schema.optionalKey(ConnectorScope),
  clientId: Schema.optionalKey(Schema.String),
  state: Schema.Literals([
    "Pending",
    "Approved",
    "Collected",
    "Denied",
    "Expired",
  ]),
  expiresAt: Schema.Number,
  revision: Schema.Natural,
})
export type PairDetail = typeof PairDetail.Type

/** Reachability is independent of permission and assignment policy. */
export const contactState = (machine: Machine, now: number) => {
  if (machine.role !== "Connector" && machine.incarnationId === null)
    return "Awaiting first check-in"
  if (machine.presence === "ContactLost") return "Disconnected"
  if (now - machine.lastSeenAt > 90_000 || now < machine.lastSeenAt)
    return "Contact stale"
  return "Fresh contact"
}

/** Only these reported capabilities may currently accept assignments. */
export const readyNow = (machine: Machine, now: number) => {
  if (
    machine.role === "Connector" ||
    machine.revoked ||
    machine.draining ||
    contactState(machine, now) !== "Fresh contact"
  )
    return []
  return machine.readyCapabilities.filter((capability) =>
    machine.capabilities.includes(capability),
  )
}

/** Small safe diagnostics, not arbitrary server response bodies. */
export class WorkersError extends Schema.TaggedError<WorkersError>()(
  "WorkersError",
  {
    reason: Schema.Literals([
      "unauthorized",
      "conflict",
      "invalid",
      "expired",
      "unavailable",
      "transport",
      "invalid_response",
      "timeout",
    ]),
  },
) {}

/** Describes uncertainty after writes without claiming that a timed-out write failed. */
export const failureText = (reason: WorkersError["reason"]) => {
  switch (reason) {
    case "unauthorized":
      return "Owner authorization is required. Sign in again, then refresh."
    case "conflict":
      return "This record changed elsewhere. Refresh the registry or review the pairing code again before making changes."
    case "invalid":
      return "The request was not accepted. Check the code and review the details again."
    case "expired":
      return "This request expired or is no longer available. Start a new join request on the worker."
    case "unavailable":
    case "transport":
    case "invalid_response":
    case "timeout":
      return "Could not confirm the result. Retained data may be stale. Refresh the registry or review the code again before retrying a change."
  }
}
