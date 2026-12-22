import { Effect, Schedule } from "effect"
import { Chat, type ChatThread } from "effect/chat"
import type { Alert } from "./Alert.ts"
import { Admission } from "./Admission.ts"

const icons = {
  fatal: "🔴",
  error: "🔴",
  warning: "🟡",
  info: "🔵",
  debug: "⚪",
} satisfies Record<Alert["level"], string>

export const announcement = (alert: Alert) =>
  `${icons[alert.level]} **${alert.project}**: ${alert.level} in ${alert.environment}\n[Open in Sentry](<https://${alert.organization}.sentry.io/issues/${alert.issueId}/>)`

/** Posts each newly saved alert once. The save never waits for the chat. */
export const announcing = Effect.fnUntraced(function* (
  admission: Admission["Service"],
  thread: ChatThread.ChatThread,
) {
  const chat = yield* Chat.Chat
  const scope = yield* Effect.scope
  const announce = (alert: Alert) =>
    chat.post(thread, { markdown: announcement(alert) }).pipe(
      Effect.retry({
        times: 5,
        schedule: Schedule.exponential("1 second"),
      }),
      Effect.catch((error) =>
        Effect.logWarning("A saved Sentry alert was not posted").pipe(
          Effect.annotateLogs({
            event: "sentry.post-failed",
            issue: alert.issueId,
            reason: error.message,
          }),
        ),
      ),
    )
  return Admission.of({
    ...admission,
    admit: (input) =>
      admission
        .admit(input)
        .pipe(
          Effect.tap((result) =>
            result.status === "accepted"
              ? announce(result.alert).pipe(Effect.forkIn(scope))
              : Effect.void,
          ),
        ),
  })
})
