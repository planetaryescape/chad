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

// A code span keeps Discord from reading mentions or markdown in text that came from the failing app.
const quoted = (title: string) => {
  const line = title.replace(/[`\s]+/g, " ").trim()
  return line === "" ? "" : `\`${line.slice(0, 200)}\`\n`
}

export const announcement = (alert: Alert, title = "") =>
  `${icons[alert.level]} **${alert.project}**: ${alert.level} in ${alert.environment}\n${quoted(title)}[Open in Sentry](<https://${alert.organization}.sentry.io/issues/${alert.issueId}/>)`

/** Posts each newly saved alert once. The save never waits for the chat. */
export const announcing = Effect.fnUntraced(function* (
  admission: Admission["Service"],
  thread: ChatThread.ChatThread,
) {
  const chat = yield* Chat.Chat
  const scope = yield* Effect.scope
  const announce = (alert: Alert, title?: string) =>
    chat.post(thread, { markdown: announcement(alert, title) }).pipe(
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
    admit: (input, title) =>
      admission
        .admit(input, title)
        .pipe(
          Effect.tap((result) =>
            result.status === "accepted"
              ? announce(result.alert, title).pipe(Effect.forkIn(scope))
              : Effect.void,
          ),
        ),
  })
})
