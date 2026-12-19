import { join } from "node:path"
import { Effect, Semaphore } from "effect"
import type * as PublicSession from "../Session.ts"
import type * as Connector from "../cloud-connectors/Client.ts"
import type * as Plugins from "../daemon/Plugins.ts"
import type * as Native from "./Native.ts"
import type * as P from "./Protocol.ts"
import { TurnError } from "./TurnExecutor.ts"

type Source = Pick<
  typeof Connector.ChatSource.Type,
  "connection" | "platform" | "threadId" | "actorId"
>
export type Handler = (
  session: PublicSession.Session,
  marker: NonNullable<P.Snapshot["reset"]>,
  source: Source,
) => Effect.Effect<void, TurnError>

export interface Request {
  readonly sessionId: string
  readonly operationId: string
  readonly cursor?: string
}
export interface Page {
  readonly claimed: boolean
  readonly next: string | null
  readonly entries: ReadonlyArray<{
    readonly sessionId: string
    readonly previousSessionId: string
    readonly operationId: string
    readonly claimed: boolean
  }>
}

export const make = Effect.fn("CloudExecutor.Reset.make")(function* (options: {
  readonly workspaceId: string
  readonly sessionsDirectory: string
  readonly sessionControl: Native.SessionControl["Service"]
  readonly plugins: Plugins.Plugins["Service"]
  readonly beforeClaim: (
    input: Request,
  ) => Effect.Effect<boolean, P.CloudError | TurnError>
  readonly claimReset: (input: Request) => Effect.Effect<Page, P.CloudError>
}) {
  const mutex = yield* Semaphore.make(1)
  const directory = (id: string) =>
    join(
      options.sessionsDirectory,
      encodeURIComponent(id).replaceAll(".", "%2E"),
    )
  const reset: Handler = Effect.fnUntraced(function* (session, marker) {
    if (marker.previousSessionId === session.id)
      return yield* new TurnError({ reason: "InvalidHistory" })
    yield* options.sessionControl.invalidate(marker.previousSessionId)
    const ready = yield* options
      .beforeClaim({
        sessionId: session.id,
        operationId: marker.operationId,
      })
      .pipe(
        Effect.mapError((error) =>
          error._tag === "LocalTurnError"
            ? error
            : new TurnError({ reason: "Unavailable" }),
        ),
      )
    if (!ready) return yield* new TurnError({ reason: "Interrupted" })
    const entries: Array<{
      sessionId: string
      previousSessionId: string
      operationId: string
      claimed: boolean
    }> = []
    const cursors = new Set<string>()
    let cursor: string | undefined
    for (;;) {
      const result = yield* options
        .claimReset({
          sessionId: session.id,
          operationId: marker.operationId,
          ...(cursor === undefined ? {} : { cursor }),
        })
        .pipe(Effect.mapError(() => new TurnError({ reason: "Unavailable" })))
      if (result.entries.length === 0)
        return yield* new TurnError({ reason: "Interrupted" })
      for (const entry of result.entries)
        yield* options.sessionControl.invalidate(entry.previousSessionId)
      entries.unshift(...result.entries.filter((entry) => entry.claimed))
      if (result.next === null) break
      if (cursors.has(result.next))
        return yield* new TurnError({ reason: "InvalidHistory" })
      cursors.add(result.next)
      cursor = result.next
    }
    for (const entry of entries) {
      yield* options.plugins
        .onSession({
          _tag: "Reset",
          previous: {
            ...session,
            id: entry.previousSessionId,
            directory: directory(entry.previousSessionId),
          },
          session: {
            ...session,
            id: entry.sessionId,
            directory: directory(entry.sessionId),
          },
        })
        .pipe(Effect.flatten)
    }
  }, mutex.withPermit)
  return reset
})
