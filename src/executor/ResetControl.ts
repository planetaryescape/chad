import { Effect, Schedule } from "effect"
import type * as PublicSession from "../Session.ts"
import { Machine } from "./Machine.ts"
import type * as Native from "./Native.ts"
import * as P from "./Protocol.ts"
import type * as Reset from "./Reset.ts"
import { TurnError } from "./TurnExecutor.ts"
import * as W from "./Wire.ts"
import { WireClient } from "./WireClient.ts"

export type Head = Pick<typeof W.ResetInput.Type, "sessionId" | "operationId">
export type Input = Pick<
  typeof W.ResetInput.Type,
  "sessionId" | "operationId" | "cursor"
>
export type Item = typeof W.ResetItem.Type
export interface Resolved {
  readonly session: PublicSession.Session
  readonly source: Parameters<Reset.Handler>[2]
}

export const client = Effect.gen(function* () {
  const wire = yield* WireClient
  const { identity } = yield* Machine
  return {
    list: Effect.fnUntraced(function* (after?: string) {
      const page = yield* wire.resetList({
        identity,
        limit: 20,
        ...(after === undefined ? {} : { after }),
      })
      if (
        page.items.some((item) => item.session.machineId !== identity.machineId)
      )
        return yield* new P.CloudError({
          operation: "resets/list",
          reason: "WrongExecution",
        })
      return page
    }),
    peek: (input: Input) => wire.resetPeek({ identity, ...input }),
    claim: (input: Input) => wire.resetClaim({ identity, ...input }),
  }
})
export type Client = Effect.Success<typeof client>
export type Inspect = (
  head: Head,
) => Effect.Effect<boolean, P.CloudError | TurnError>

export const inspect = (options: {
  readonly client: Client
  readonly sessionControl: Native.SessionControl["Service"]
}): Inspect =>
  Effect.fnUntraced(function* (head: Head) {
    const pages: Array<
      ReadonlyArray<(typeof W.ResetPeek.Type.entries)[number]>
    > = []
    const seen = new Set<string>([head.sessionId])
    let cursor: string | undefined
    for (;;) {
      const page = yield* options.client.peek({
        ...head,
        ...(cursor === undefined ? {} : { cursor }),
      })
      if (page.entries.length === 0)
        return yield* new TurnError({ reason: "Interrupted" })
      pages.push(page.entries)
      if (page.next === null) break
      if (seen.has(page.next))
        return yield* new TurnError({ reason: "InvalidHistory" })
      seen.add(page.next)
      cursor = page.next
    }
    const entries = pages.reverse().flat()
    const latest = entries.at(-1)
    if (
      latest?.sessionId !== head.sessionId ||
      latest.operationId !== head.operationId
    )
      return yield* new TurnError({ reason: "InvalidHistory" })
    const previousIds = new Set<string>()
    for (const [index, entry] of entries.entries()) {
      if (
        entry.previousSessionId === head.sessionId ||
        entry.previousSessionId === entry.sessionId ||
        previousIds.has(entry.previousSessionId) ||
        (index > 0 && entries[index - 1]?.sessionId !== entry.previousSessionId)
      )
        return yield* new TurnError({ reason: "InvalidHistory" })
      previousIds.add(entry.previousSessionId)
    }
    const active = yield* options.sessionControl.activeIds
    yield* Effect.forEach(
      entries,
      (entry) => options.sessionControl.invalidate(entry.previousSessionId),
      { discard: true },
    )
    return !active.some((id) => previousIds.has(id))
  })

export const make = (options: {
  readonly client: Client
  readonly inspect: Inspect
  readonly reset: Reset.Handler
  readonly resolve: (
    item: Item,
  ) => Effect.Effect<Resolved, P.CloudError | TurnError>
}) => {
  const pass = Effect.fnUntraced(function* () {
    const seen = new Set<string>()
    let after: string | undefined
    for (;;) {
      const page = yield* options.client.list(after)
      for (const item of page.items) {
        const head = {
          sessionId: item.session.sessionId,
          operationId: item.reset.operationId,
        }
        const ready = yield* options.inspect(head)
        if (!ready || item.target === null || item.kind === null) continue
        const resolved = yield* options.resolve(item)
        if (resolved.session.id !== item.session.sessionId)
          return yield* new TurnError({ reason: "InvalidHistory" })
        yield* options.reset(resolved.session, item.reset, resolved.source)
      }
      if (page.next === null) return
      if (seen.has(page.next))
        return yield* new P.CloudError({
          operation: "resets/list",
          reason: "InvalidResponse",
        })
      seen.add(page.next)
      after = page.next
    }
  })
  const run = pass().pipe(
    Effect.catch((error) => {
      if (error._tag === "LocalTurnError" && error.reason === "Interrupted")
        return Effect.void
      return Effect.logWarning("Cloud reset processing is paused")
    }),
    Effect.repeat(Schedule.spaced("2 seconds")),
    Effect.andThen(Effect.never),
  )
  return { pass, run }
}
