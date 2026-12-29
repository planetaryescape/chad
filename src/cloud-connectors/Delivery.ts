import { randomUUID } from "node:crypto"
import { Effect, Exit, Redacted, Schema, Semaphore } from "effect"
import type * as Native from "../daemon/Notices.ts"
import { ConnectorError, makeRequest, type ScopedConfig } from "./Client.ts"
import { Notice, Reserved } from "./Notice.ts"

const Cursor = Schema.Struct({
  scopeKind: Schema.Literals(["Machine", "Workspace"]),
  scopeOwner: Schema.NonEmptyString,
  key: Schema.NonEmptyString,
})
const Page = Schema.Struct({
  items: Schema.Array(Notice),
  next: Schema.NullOr(Cursor),
})

/** Dispatches existing cloud intents only; it never loads or runs an executor. */
export const make = Effect.fn("CloudConnector.Delivery.make")(
  function* (options: {
    readonly config: ScopedConfig
    readonly workspaceId: string
    readonly connections: ReadonlyArray<string>
    readonly post: Native.Post
  }) {
    const request = yield* makeRequest(options.config)
    const mutex = yield* Semaphore.make(1)
    const owner = {
      workspaceId: options.workspaceId,
      connectorId: options.config.connectorId,
      ...(options.config.ownershipGeneration === undefined
        ? {}
        : { ownershipGeneration: options.config.ownershipGeneration }),
    }
    const acknowledgements = new Map<
      string,
      {
        readonly notice: typeof Notice.Type
        readonly result: "Delivered" | "Unknown"
      }
    >()
    const key = (notice: typeof Notice.Type) =>
      JSON.stringify([notice.scope, notice.key, notice.generation])
    const address = (notice: typeof Notice.Type) => ({
      owner,
      scope: notice.scope,
      key: notice.key,
      connectionId: notice.target.connectionId,
      generation: notice.generation,
    })
    const acknowledge = Effect.fn("CloudConnector.Delivery.acknowledge")(
      function* (notice: typeof Notice.Type, result: "Delivered" | "Unknown") {
        if (notice.delivery._tag !== "Reserved") return
        yield* request("/api/persistence/notices/acknowledge", Notice, {
          ...address(notice),
          reservationId: notice.delivery.reservationId,
          result,
        })
        acknowledgements.delete(key(notice))
      },
    )
    const deliver = Effect.fn("CloudConnector.Delivery.deliver")(function* (
      notice: typeof Notice.Type,
    ) {
      if (!notice.holds || notice.delivery._tag !== "Pending") return
      const reserved = yield* request(
        "/api/persistence/notices/reserve",
        Reserved,
        {
          ...address(notice),
          expectedRevision: notice.revision,
          reservationId: randomUUID(),
        },
      )
      if (reserved._tag !== "Granted") return
      const { target, text } = reserved.dispatch
      yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          // Until provider success is observed, a stopped send is uncertain.
          acknowledgements.set(key(notice), {
            notice: reserved.notice,
            result: "Unknown",
          })
          const sent = yield* Effect.exit(
            restore(
              options.post(
                { connection: target.connectionId, thread: target.threadId },
                target.direct ?? false,
                text.replaceAll(
                  Redacted.value(options.config.token),
                  "[connector credential]",
                ),
              ),
            ),
          )
          const result = Exit.isSuccess(sent) ? "Delivered" : "Unknown"
          acknowledgements.set(key(notice), { notice: reserved.notice, result })
          yield* acknowledge(reserved.notice, result)
        }),
      )
    })
    const each = Effect.fnUntraced(function* (
      connectionId: string,
      visit: (
        notice: typeof Notice.Type,
      ) => Effect.Effect<void, ConnectorError>,
    ) {
      let after: typeof Cursor.Type | undefined
      for (;;) {
        const page = yield* request(
          "/api/persistence/notices/deliveries",
          Page,
          {
            owner,
            connectionId,
            phase: "Pending",
            limit: 10,
            ...(after === undefined ? {} : { after }),
          },
        )
        for (const notice of page.items) yield* visit(notice)
        if (page.next === null) return
        if (JSON.stringify(page.next) === JSON.stringify(after))
          return yield* new ConnectorError({ reason: "InvalidResponse" })
        after = page.next
      }
    })
    const flush = Effect.fn("CloudConnector.Delivery.flush")(function* () {
      // A lost acknowledgement retries the result, never the provider send.
      for (const { notice, result } of acknowledgements.values())
        yield* acknowledge(notice, result)
      for (const connection of options.connections) {
        // Another process may still be sending a Reserved notice. Only its sender or
        // explicit owner reconciliation can settle it; restarting never resends it.
        yield* each(connection, deliver)
      }
    }, mutex.withPermits(1))
    return { flush }
  },
)
