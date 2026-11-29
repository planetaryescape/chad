import { Schema } from "effect"

export const SentryAlert = Schema.Struct({
  source: Schema.Literal("sentry"),
  state: Schema.Literal("firing"),
  deliveryId: Schema.String,
  fingerprint: Schema.String,
  organization: Schema.String,
  projectId: Schema.String,
  project: Schema.String,
  issueId: Schema.String,
  eventId: Schema.String,
  observedAt: Schema.Finite,
  level: Schema.Literals(["fatal", "error", "warning", "info", "debug"]),
  environment: Schema.String,
  dispatch: Schema.Literals(["pending", "scheduled"]),
})
export type SentryAlert = typeof SentryAlert.Type

export const SentryPage = Schema.Struct({
  alerts: Schema.Array(SentryAlert),
  next: Schema.NullOr(Schema.String),
})
export type SentryPage = typeof SentryPage.Type
