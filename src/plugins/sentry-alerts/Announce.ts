import { Context, Effect, Semaphore } from "effect"
import * as Plugin from "../../Plugin.ts"
import type { Alert } from "./Alert.ts"
import { Admission, type AdmissionUnavailable } from "./Admission.ts"

/** The activation-owned recovery pass, independent of automatic investigations. */
export class AnnouncementRecovery extends Context.Service<
  AnnouncementRecovery,
  { readonly run: Effect.Effect<void, AdmissionUnavailable> }
>()("chad/plugins/sentry/AnnouncementRecovery") {}

const icons = {
  fatal: "🔴",
  error: "🔴",
  warning: "🟡",
  info: "🔵",
  debug: "⚪",
} satisfies Record<Alert["level"], string>

/** Safe metadata only: transient private titles never enter durable event payloads. */
export const announcement = (alert: Alert) =>
  `${icons[alert.level]} **${alert.project}**: ${alert.level} in ${alert.environment}\n[Open in Sentry](<https://${alert.organization}.sentry.io/issues/${alert.issueId}/>)`

/** Hands durable intents to the bound outbox; acceptance never waits for delivery. */
export const announcing = Effect.fnUntraced(function* (
  admission: Admission["Service"],
) {
  const announcements = yield* Plugin.Announcements
  const scope = yield* Effect.scope
  const semaphore = yield* Semaphore.make(1)
  const announcePending = Effect.gen(function* () {
    const pending = yield* admission.pendingAnnouncements
    for (const event of pending) {
      yield* announcements.publish(event).pipe(
        Effect.andThen(admission.markAnnounced(event.eventId)),
        Effect.catch((error) =>
          Effect.logWarning(
            "A saved Sentry announcement handoff is pending",
          ).pipe(
            Effect.annotateLogs({
              event: "sentry.handoff-failed",
              reason: error.reason,
            }),
          ),
        ),
      )
    }
  }).pipe(semaphore.withPermits(1))
  const service = Admission.of({
    ...admission,
    admit: (input, title) =>
      admission
        .admit(input, title)
        .pipe(
          Effect.tap(() =>
            announcePending.pipe(Effect.ignore, Effect.forkIn(scope)),
          ),
        ),
  })
  return { ...service, announcePending }
})
