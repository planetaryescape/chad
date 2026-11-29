import { createHash } from "node:crypto"
import { Schema } from "effect"

const Identifier = Schema.String.check(Schema.isPattern(/^[1-9][0-9]{0,19}$/))
const Slug = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,80}$/))

const Evidence = Schema.Struct({
  organization: Slug,
  projectId: Identifier,
  project: Slug,
  issueId: Identifier,
  eventId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/)),
  observedAt: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(0),
    Schema.isLessThanOrEqualTo(8_640_000_000_000_000),
  ),
})

export const deliveryIdentity = (evidence: typeof Evidence.Type) =>
  `sentry-v1-${createHash("sha256")
    .update(
      JSON.stringify({
        organization: evidence.organization,
        projectId: evidence.projectId,
        project: evidence.project,
        issueId: evidence.issueId,
        eventId: evidence.eventId,
        observedAt: evidence.observedAt,
      }),
    )
    .digest("hex")}`

export const issueFingerprint = (
  evidence: Pick<
    typeof Evidence.Type,
    "organization" | "projectId" | "issueId"
  >,
) => `${evidence.organization}:${evidence.projectId}:${evidence.issueId}`

export const Alert = Schema.Struct({
  source: Schema.Literal("sentry"),
  state: Schema.Literal("firing"),
  deliveryId: Schema.String.check(Schema.isPattern(/^sentry-v1-[a-f0-9]{64}$/)),
  fingerprint: Schema.String.check(Schema.isMaxLength(150)),
  ...Evidence.fields,
  level: Schema.Literals(["fatal", "error", "warning", "info", "debug"]),
  environment: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_./-]{1,64}$/)),
}).check(
  Schema.makeFilter(
    (alert) =>
      alert.deliveryId === deliveryIdentity(alert) &&
      alert.fingerprint === issueFingerprint(alert),
  ),
)

export interface Alert extends Schema.Schema.Type<typeof Alert> {}

export const serializeAlert = (alert: Alert) =>
  JSON.stringify({
    source: alert.source,
    state: alert.state,
    deliveryId: alert.deliveryId,
    fingerprint: alert.fingerprint,
    organization: alert.organization,
    projectId: alert.projectId,
    project: alert.project,
    issueId: alert.issueId,
    eventId: alert.eventId,
    observedAt: alert.observedAt,
    level: alert.level,
    environment: alert.environment,
  })
