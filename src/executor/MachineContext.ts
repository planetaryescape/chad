import { Effect, Schema } from "effect"
import type { Config } from "./Config.ts"
import { CloudError, Id, Sequence } from "./Protocol.ts"
import * as RemoteHttp from "./RemoteHttp.ts"

const Connection = Schema.Struct({
  connectionId: Id,
  platform: Schema.Literal("discord"),
  actorIds: Schema.Array(Id),
  policyRevision: Sequence,
  ownershipGeneration: Sequence,
  canExecute: Schema.Boolean,
  canProduce: Schema.Boolean,
})
const Page = Schema.Struct({
  workspaceId: Id,
  machineId: Id,
  items: Schema.Array(Connection).check(Schema.isMaxLength(50)),
  next: Schema.NullOr(Id),
})

/** Discovery only. Every operation still checks its current cloud authority. */
export const make = Effect.fn("CloudExecutor.MachineContext.make")(function* (
  config: Config,
  workspaceId: string,
) {
  const request = yield* RemoteHttp.make(config)
  let connections: ReadonlyArray<typeof Connection.Type> = []
  const refresh = Effect.fn("CloudExecutor.MachineContext.refresh")(
    function* () {
      const items: Array<typeof Connection.Type> = []
      let after: string | undefined
      for (let count = 0; count < 1000; count++) {
        const page = yield* request(
          "/api/connections/machine-context",
          { workspaceId, limit: 50, ...(after === undefined ? {} : { after }) },
          Page,
        )
        if (
          page.machineId !== config.machineId ||
          page.workspaceId !== workspaceId
        )
          return yield* new CloudError({
            operation: "machine-context",
            reason: "InvalidResponse",
          })
        for (const item of page.items) {
          const previous = items.at(-1)?.connectionId ?? after
          if (previous !== undefined && item.connectionId <= previous)
            return yield* new CloudError({
              operation: "machine-context",
              reason: "InvalidResponse",
            })
          items.push(item)
        }
        if (page.next === null) {
          const changed = JSON.stringify(connections) !== JSON.stringify(items)
          connections = items
          return changed
        }
        if (page.next !== items.at(-1)?.connectionId || page.items.length === 0)
          return yield* new CloudError({
            operation: "machine-context",
            reason: "InvalidResponse",
          })
        after = page.next
      }
      return yield* new CloudError({
        operation: "machine-context",
        reason: "InvalidResponse",
      })
    },
    Effect.onError(() =>
      Effect.sync(() => {
        connections = []
      }),
    ),
  )
  yield* refresh()
  return { connections: () => connections, refresh }
})
