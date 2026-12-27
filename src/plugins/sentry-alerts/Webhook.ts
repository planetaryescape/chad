import { createHmac, timingSafeEqual } from "node:crypto"
import { Config, DateTime, Effect, Redacted, Schema } from "effect"
import { Alert, deliveryIdentity, issueFingerprint } from "./Alert.ts"

export const maxBodyBytes = 1024 * 1024

const Projects = Schema.Array(
  Schema.Struct({
    id: Alert.fields.projectId,
    slug: Alert.fields.project,
  }),
).check(
  Schema.isMaxLength(1000),
  Schema.makeFilter(
    (projects) =>
      new Set(projects.map((project) => project.id)).size === projects.length &&
      new Set(projects.map((project) => project.slug)).size === projects.length,
  ),
)

const Settings = Schema.Struct({
  organization: Alert.fields.organization,
  projects: Projects,
  projectScope: Schema.optionalKey(
    Schema.Literals(["registered", "organization"]),
  ),
  signingSecret: Schema.Redacted(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    { disallowJsonEncode: true },
  ),
}).check(
  Schema.makeFilter(
    (settings) =>
      settings.projectScope === "organization" || settings.projects.length > 0,
  ),
)

export const config = Config.all({
  organization: Config.schema(Alert.fields.organization, "organization"),
  projects: Config.schema(Projects, "projects"),
  projectScope: Config.Literals(
    ["registered", "organization"],
    "projectScope",
  ).pipe(Config.withDefault("registered")),
  signingSecret: Config.Redacted("signingSecret"),
})

const Request = Schema.Struct({
  body: Schema.Uint8Array,
  headers: Schema.Struct({
    "sentry-hook-signature": Schema.String.check(
      Schema.isPattern(/^[a-fA-F0-9]{64}$/),
    ),
    "sentry-hook-timestamp": Schema.String.check(
      Schema.isPattern(/^[0-9]{10}$/),
    ),
    "sentry-hook-resource": Schema.String,
  }),
})

const Payload = Schema.Struct({
  action: Schema.String,
  installation: Schema.Struct({
    uuid: Schema.String.check(Schema.isUUID()),
  }),
  data: Schema.Struct({
    event: Schema.Struct({
      project: Schema.Union([
        Alert.fields.projectId,
        Schema.Int.check(
          Schema.isGreaterThan(0),
          Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
        ),
      ]),
      issue_id: Alert.fields.issueId,
      event_id: Alert.fields.eventId,
      datetime: Schema.DateTimeUtcFromString,
      level: Alert.fields.level,
      title: Schema.optionalKey(Schema.String),
      environment: Schema.optionalKey(Alert.fields.environment),
      tags: Schema.Array(
        Schema.Tuple([
          Schema.String.check(Schema.isMaxLength(200)),
          Schema.String.check(Schema.isMaxLength(2000)),
        ]),
      ).check(Schema.isMaxLength(100)),
      web_url: Schema.String.check(Schema.isMaxLength(2000)),
      url: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2000))),
    }),
  }),
})

const EventLocation = Schema.Struct({
  organization: Alert.fields.organization,
  project: Alert.fields.project,
  eventId: Alert.fields.eventId,
})

const Now = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
)

export class InvalidSettings extends Schema.TaggedError<InvalidSettings>()(
  "SentryInvalidSettings",
  {},
) {}

export class InvalidWebhook extends Schema.TaggedError<InvalidWebhook>()(
  "SentryInvalidWebhook",
  {
    reason: Schema.Literals([
      "unauthorized",
      "stale",
      "forbidden",
      "unsupported",
      "body_too_large",
      "invalid_payload",
      "invalid_clock",
    ]),
  },
) {}

export const makeWebhookParser = Effect.fnUntraced(function* (
  options: unknown,
) {
  const settings = yield* Schema.decodeUnknownEffect(Settings)(options).pipe(
    Effect.mapError(() => new InvalidSettings({})),
  )

  return Effect.fnUntraced(function* (input: unknown, now: number) {
    const invalid = () => new InvalidWebhook({ reason: "invalid_payload" })
    const request = yield* Schema.decodeUnknownEffect(Request)(input).pipe(
      Effect.mapError(() => new InvalidWebhook({ reason: "unauthorized" })),
    )
    const currentTime = yield* Schema.decodeEffect(Now)(now).pipe(
      Effect.mapError(() => new InvalidWebhook({ reason: "invalid_clock" })),
    )
    if (request.body.byteLength > maxBodyBytes) {
      return yield* new InvalidWebhook({ reason: "body_too_large" })
    }
    const body = new Uint8Array(request.body)
    const expected = createHmac(
      "sha256",
      Redacted.value(settings.signingSecret),
    )
      .update(body)
      .digest()
    if (
      !timingSafeEqual(
        expected,
        Buffer.from(request.headers["sentry-hook-signature"], "hex"),
      )
    ) {
      return yield* new InvalidWebhook({ reason: "unauthorized" })
    }
    const timestamp = Number(request.headers["sentry-hook-timestamp"]) * 1000
    if (Math.abs(currentTime - timestamp) > 300_000) {
      return yield* new InvalidWebhook({ reason: "stale" })
    }
    if (request.headers["sentry-hook-resource"] !== "event_alert") {
      return yield* new InvalidWebhook({ reason: "unsupported" })
    }
    const text = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(body),
      catch: invalid,
    })
    const payload = yield* Schema.decodeEffect(Schema.fromJsonString(Payload))(
      text,
    ).pipe(Effect.mapError(invalid))
    if (payload.action !== "triggered") {
      return yield* new InvalidWebhook({ reason: "unsupported" })
    }
    const event = payload.data.event
    const projectId = yield* Schema.decodeEffect(Alert.fields.projectId)(
      String(event.project),
    ).pipe(Effect.mapError(invalid))
    let project = settings.projects.find((entry) => entry.id === projectId)
    const forbidden = () => new InvalidWebhook({ reason: "forbidden" })
    const eventUrl = event.url
    if (eventUrl !== undefined) {
      const endpoint = yield* Effect.try({
        try: () => new URL(eventUrl),
        catch: forbidden,
      })
      const match =
        /^\/api\/0\/projects\/([^/]+)\/([^/]+)\/events\/([^/]+)\/?$/.exec(
          endpoint.pathname,
        )
      const location = yield* Schema.decodeUnknownEffect(EventLocation)({
        organization: match?.[1],
        project: match?.[2],
        eventId: match?.[3],
      }).pipe(Effect.mapError(forbidden))
      if (
        endpoint.protocol !== "https:" ||
        endpoint.username !== "" ||
        endpoint.password !== "" ||
        endpoint.port !== "" ||
        endpoint.search !== "" ||
        endpoint.hash !== "" ||
        ![
          "sentry.io",
          "us.sentry.io",
          `${settings.organization}.sentry.io`,
        ].includes(endpoint.hostname) ||
        location.organization !== settings.organization ||
        location.eventId !== event.event_id
      ) {
        return yield* forbidden()
      }
      if (
        (project !== undefined && project.slug !== location.project) ||
        settings.projects.some(
          (entry) => entry.slug === location.project && entry.id !== projectId,
        )
      ) {
        return yield* forbidden()
      }
      if (project === undefined && settings.projectScope === "organization") {
        project = { id: projectId, slug: location.project }
      }
    }
    if (project === undefined) return yield* forbidden()
    const url = yield* Effect.try({
      try: () => new URL(event.web_url),
      catch: invalid,
    })
    const issuePath = `/issues/${event.issue_id}/`
    const issuePaths = [issuePath, `${issuePath}events/${event.event_id}/`]
    const organizationPaths = issuePaths.map(
      (path) => `/organizations/${settings.organization}${path}`,
    )
    const allowedUrl =
      url.protocol === "https:" &&
      url.username === "" &&
      url.password === "" &&
      url.port === "" &&
      ((url.hostname === `${settings.organization}.sentry.io` &&
        issuePaths.includes(url.pathname)) ||
        ((url.hostname === "sentry.io" || url.hostname === "us.sentry.io") &&
          organizationPaths.includes(url.pathname)))
    if (!allowedUrl) {
      return yield* new InvalidWebhook({ reason: "forbidden" })
    }
    const environments = new Set(
      event.tags
        .filter(([key]) => key === "environment")
        .map(([, value]) => value),
    )
    if (event.environment !== undefined) {
      environments.add(event.environment)
    }
    if (environments.size > 1) return yield* invalid()
    const environment = [...environments][0] ?? "unknown"
    const evidence = {
      organization: settings.organization,
      projectId: project.id,
      project: project.slug,
      issueId: event.issue_id,
      eventId: event.event_id,
      observedAt: DateTime.toEpochMillis(event.datetime),
    }
    const alert = yield* Schema.decodeEffect(Alert)({
      source: "sentry",
      state: "firing",
      deliveryId: deliveryIdentity(evidence),
      fingerprint: issueFingerprint(evidence),
      ...evidence,
      level: event.level,
      environment,
    }).pipe(Effect.mapError(invalid))
    return { alert, title: event.title }
  })
})
