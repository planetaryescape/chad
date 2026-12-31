import { Effect, Match, Redacted, Schedule, Schema } from "effect"
import type { ChatThread } from "effect/chat"
import * as Plugin from "../Plugin.ts"
import { Announcement, Notice } from "../cloud-connectors/Notice.ts"
import type { Config } from "./Config.ts"
import type { CloudError } from "./Protocol.ts"
import * as RemoteHttp from "./RemoteHttp.ts"

export const make = Effect.fn("CloudExecutor.Announcements.make")(function* (
  config: Config,
  options: {
    readonly workspaceId: string
    readonly address: (
      thread: ChatThread.ChatThread,
    ) => Effect.Effect<typeof Announcement.Type.target, CloudError>
    readonly redact: (plugin: string, text: string) => string
  },
) {
  const request = yield* RemoteHttp.make(config)
  const producer = {
    _tag: "Producer",
    workspaceId: options.workspaceId,
    machineId: config.machineId,
  }
  const failure = (error: CloudError) =>
    new Plugin.AnnouncementError({
      reason: Match.value(error.reason).pipe(
        Match.when("InvalidInput", () => "InvalidInput" as const),
        Match.when("Rejected", () => {
          if (error.status === 409) return "Conflict" as const
          if (error.status === 401 || error.status === 403)
            return "Forbidden" as const
          if (error.status === 400 || error.status === 413)
            return "InvalidInput" as const
          return "Unavailable" as const
        }),
        Match.whenOr(
          "WrongExecution",
          "CapabilityUnavailable",
          () => "Forbidden" as const,
        ),
        Match.whenOr(
          "Transport",
          "InvalidResponse",
          "Unresolved",
          "LocalExecution",
          "LockHeld",
          "RecoveryState",
          () => "Unavailable" as const,
        ),
        Match.exhaustive,
      ),
    })
  return (plugin: string): Plugin.Announcements["Service"] => ({
    publish: Effect.fn("CloudExecutor.Announcements.publish")(
      function* (input) {
        const target = yield* options
          .address(input.thread)
          .pipe(Effect.mapError(failure))
        const event = yield* Schema.decodeEffect(Announcement)({
          plugin,
          eventId: input.eventId,
          target,
          text: options
            .redact(plugin, input.text)
            .replaceAll(Redacted.value(config.token), "[machine credential]"),
        }).pipe(
          Effect.mapError(
            () => new Plugin.AnnouncementError({ reason: "InvalidInput" }),
          ),
        )
        const notice = yield* request(
          "/api/persistence/notices/announce",
          { producer, ...event },
          Notice,
        ).pipe(
          Effect.retry({
            times: 3,
            schedule: Schedule.exponential("100 millis"),
            while: (error) =>
              error.reason === "Transport" ||
              (error.reason === "Rejected" &&
                error.status !== undefined &&
                (error.status === 429 || error.status >= 500)),
          }),
          Effect.mapError(failure),
        )
        if (
          notice.scope._tag !== "Machine" ||
          notice.scope.workspaceId !== options.workspaceId ||
          notice.scope.machineId !== config.machineId ||
          notice.key !== `event:${JSON.stringify([plugin, event.eventId])}` ||
          notice.event?.plugin !== plugin ||
          notice.event.eventId !== event.eventId ||
          notice.event.actorId !== event.target.actorId ||
          notice.target.connectionId !== target.connectionId ||
          notice.target.threadId !== `discord:${target.threadId}` ||
          notice.text !== event.text ||
          !notice.holds ||
          notice.generation !== 1
        )
          return yield* new Plugin.AnnouncementError({ reason: "Unavailable" })
      },
    ),
  })
})
