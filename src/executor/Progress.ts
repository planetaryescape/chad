import type * as AgentOutput from "clanka/AgentOutput"
import { DateTime, Duration, Effect, Option, Schema } from "effect"
import type * as PublicSession from "../Session.ts"
import * as Messages from "../Messages.ts"
import type { ChatService } from "../daemon/Chats.ts"
import * as Format from "../daemon/Format.ts"
import * as StatusMessage from "../daemon/StatusMessage.ts"
import type { TimerTarget } from "./LocalSessionLive.ts"
import { ChatSource } from "../cloud-connectors/Client.ts"
import type * as P from "./Protocol.ts"
import type { Feedback } from "./ReceiptFeedback.ts"
import { TurnError } from "./TurnExecutor.ts"
import type { Authority } from "./TurnExecutor.ts"

export interface Progress {
  readonly observe: (part: AgentOutput.Output) => Effect.Effect<void>
  readonly remove: Effect.Effect<void>
}

export const make = (options: {
  readonly chat: (
    execution: P.ExecutionRef,
    source: (typeof TimerTarget.Type)["source"],
    beforeAction: Authority["beforeAction"],
  ) => ChatService
  readonly sources: ReadonlyMap<string, typeof TimerTarget.Type>
  readonly interval: Duration.Duration
  readonly scrub: (sessionId: string, text: string) => string
  readonly takeReceipt?: Feedback["take"]
}) =>
  Effect.fnUntraced(function* (
    execution: P.ExecutionRef,
    turn: PublicSession.Turn,
    snapshot: P.Snapshot,
    beforeAction: Authority["beforeAction"],
  ) {
    const parsed = Schema.decodeUnknownOption(ChatSource)(snapshot.metadata)
    const source =
      options.sources.get(turn.session.id)?.source ??
      Option.getOrUndefined(parsed)
    if (source === undefined)
      return yield* new TurnError({ reason: "InvalidHistory" })
    const chat = options.chat(execution, source, beforeAction)
    const stored = Option.isSome(parsed)
      ? yield* options.takeReceipt?.(parsed.value.messageId) ?? Effect.undefined
      : undefined
    const status = yield* StatusMessage.open({
      chat,
      thread: turn.session.thread,
      format: Format.discord,
      at: DateTime.toEpochMillis(turn.startedAt),
      stored,
      interval: options.interval,
      scope: yield* Effect.scope,
    })
    if (status === "gone")
      return yield* new TurnError({ reason: "Unavailable" })
    yield* Effect.addFinalizer(() => status.remove)
    const add = (line: string) =>
      status.add(options.scrub(turn.session.id, line))
    if (stored !== undefined) yield* add(Messages.receiptWorking)
    if (turn.resumed) yield* add(Messages.statusRestarted())
    let retries = 0
    return {
      remove: status.remove,
      observe: Effect.fnUntraced(function* (part: AgentOutput.Output) {
        const inner = part._tag === "SubagentPart" ? part.part : part
        switch (inner._tag) {
          case "ScriptDelta":
            return yield* add(
              Messages.statusScript(
                options.scrub(turn.session.id, inner.delta),
              ),
            )
          case "SubagentStart":
            return yield* add(
              Messages.statusSubagent(
                options.scrub(turn.session.id, inner.prompt),
              ),
            )
          case "CompactionEnded":
            return yield* add(Messages.statusCompaction())
          case "ErrorRetry":
            return yield* add(
              Messages.statusRetry(inner.error.reason._tag, ++retries),
            )
        }
      }),
    } satisfies Progress
  })
