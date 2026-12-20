import { randomUUID } from "node:crypto"
import { Effect, Exit, Redacted, Schema, Semaphore } from "effect"
import * as Native from "../daemon/Notices.ts"
import type { Config } from "./Config.ts"
import { CloudError, Id } from "./Protocol.ts"
import * as RemoteHttp from "./RemoteHttp.ts"

const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const Target = Schema.Struct({
  connectionId: Id,
  threadId: Schema.String,
  direct: Schema.NullOr(Schema.Boolean),
})
const Reservation = {
  reservationId: Id,
  text: Schema.String,
  target: Target,
}
export const Notice = Schema.Struct({
  scope: Schema.TaggedStruct("Machine", { workspaceId: Id, machineId: Id }),
  key: Id,
  revision: Revision,
  generation: Revision,
  holds: Schema.Boolean,
  recordedAt: Schema.NullOr(Schema.Number),
  lastSentAt: Schema.NullOr(Schema.Number),
  text: Schema.String,
  target: Target,
  attempts: Schema.Int,
  delivery: Schema.Union([
    Schema.TaggedStruct("Pending", {}),
    Schema.TaggedStruct("Suppressed", {
      reason: Schema.Literals(["recorded", "quiet"]),
    }),
    Schema.TaggedStruct("Reserved", Reservation),
    Schema.TaggedStruct("Observed", {
      ...Reservation,
      result: Schema.Literals(["Delivered", "NotDelivered", "Unknown"]),
      evidence: Schema.NullOr(Id),
    }),
  ]),
})
const Page = Schema.Struct({
  items: Schema.Array(Notice),
  next: Schema.NullOr(Id),
})
const Reserved = Schema.Union([
  Schema.TaggedStruct("Granted", {
    notice: Notice,
    dispatch: Schema.Struct(Reservation),
  }),
  Schema.TaggedStruct("AlreadyReserved", { notice: Notice }),
  Schema.TaggedStruct("AlreadyObserved", { notice: Notice }),
])

export type Send = (
  destination: Native.Destination,
  notice: Native.Notice,
) => Effect.Effect<void, CloudError>

export const make = Effect.fn("CloudExecutor.Notices.make")(
  function* (options: {
    readonly config: Config
    readonly workspaceId: string
    readonly connections: () => ReadonlyArray<string>
    readonly destination: Native.Destination | undefined
    readonly post: Native.Post
    readonly direct: (
      destination: Native.Destination,
    ) => Effect.Effect<boolean | undefined>
    readonly redact?: (text: string) => string
  }) {
    const post = yield* RemoteHttp.make(options.config)
    const mutex = yield* Semaphore.make(1)
    const scope = {
      _tag: "Machine",
      workspaceId: options.workspaceId,
      machineId: options.config.machineId,
    }
    const owner = {
      workspaceId: options.workspaceId,
      connectorId: options.config.machineId,
    }
    let destination = options.destination
    const redact = (text: string) =>
      (options.redact?.(text) ?? text).replaceAll(
        Redacted.value(options.config.token),
        "[machine credential]",
      )
    const live = new Map<string, string>()
    const pending = new Map<
      string,
      { readonly mode: "Raise" | "Record"; readonly notice: Native.Notice }
    >()
    const clears = new Set<string>()
    const acknowledgements = new Map<
      string,
      {
        readonly notice: typeof Notice.Type
        readonly result: "Delivered" | "Unknown"
      }
    >()
    const address = (notice: typeof Notice.Type) => ({
      owner,
      scope,
      key: notice.key,
      connectionId: notice.target.connectionId,
    })
    const acknowledge = Effect.fnUntraced(function* (
      notice: typeof Notice.Type,
      result: "Delivered" | "Unknown",
    ) {
      const delivery = notice.delivery
      if (delivery._tag !== "Reserved") return
      yield* post(
        "/api/persistence/notices/acknowledge",
        {
          ...address(notice),
          generation: notice.generation,
          reservationId: delivery.reservationId,
          result,
        },
        Notice,
      )
      acknowledgements.delete(notice.key)
    })
    const deliver = Effect.fnUntraced(function* (notice: typeof Notice.Type) {
      if (!notice.holds || notice.delivery._tag !== "Pending") return
      const reserved = yield* post(
        "/api/persistence/notices/reserve",
        {
          ...address(notice),
          generation: notice.generation,
          expectedRevision: notice.revision,
          reservationId: randomUUID(),
        },
        Reserved,
      )
      if (reserved._tag !== "Granted") return
      const { target, text } = reserved.dispatch
      let result: "Delivered" | "Unknown" = "Unknown"
      acknowledgements.set(notice.key, { notice: reserved.notice, result })
      yield* Effect.uninterruptibleMask((restore) =>
        Effect.exit(
          restore(
            options.post(
              { connection: target.connectionId, thread: target.threadId },
              target.direct ?? false,
              redact(text),
            ),
          ),
        ).pipe(
          Effect.flatMap((exit) => {
            if (Exit.isSuccess(exit)) result = "Delivered"
            acknowledgements.set(notice.key, {
              notice: reserved.notice,
              result,
            })
            return acknowledge(reserved.notice, result)
          }),
        ),
      )
    })
    const list = Effect.fnUntraced(function* (
      connectionId: string,
      phase: string,
    ) {
      const items: Array<typeof Notice.Type> = []
      let after: string | undefined
      for (;;) {
        const page = yield* post(
          "/api/persistence/notices/list",
          {
            owner,
            scope,
            connectionId,
            phase,
            limit: 50,
            ...(after === undefined ? {} : { after }),
          },
          Page,
        )
        items.push(...page.items)
        if (page.next === null) return items
        if (page.next === after)
          return yield* new CloudError({
            operation: "notices/list",
            reason: "InvalidResponse",
          })
        after = page.next
      }
    })
    const flush = Effect.fnUntraced(function* () {
      for (const { notice, result } of acknowledgements.values())
        yield* acknowledge(notice, result)
      if (destination !== undefined) {
        const direct = yield* options.direct(destination)
        for (const [key, input] of pending) {
          const notice = yield* post(
            "/api/persistence/notices/record-intent",
            {
              owner,
              scope,
              key,
              target: {
                connectionId: destination.connection,
                threadId: destination.thread,
                direct: direct ?? null,
              },
              text: input.notice.text,
              mode: input.mode,
            },
            Notice,
          )
          pending.delete(key)
          yield* deliver(notice)
        }
        for (const key of clears) {
          yield* post(
            "/api/persistence/notices/clear",
            {
              owner,
              scope,
              key,
              connectionId: destination.connection,
            },
            Notice,
          ).pipe(
            Effect.catchIf(
              (error) => error.status === 404,
              () => Effect.void,
            ),
          )
          clears.delete(key)
        }
      }
      for (const connection of options.connections()) {
        for (const notice of yield* list(connection, "Reserved")) {
          yield* acknowledge(notice, "Unknown")
        }
        for (const notice of yield* list(connection, "Pending"))
          yield* deliver(notice)
      }
    }, mutex.withPermits(1))
    const safeFlush = flush().pipe(
      Effect.catch(() =>
        Effect.logWarning(
          "Cloud notices await persistence or delivery acknowledgement",
        ),
      ),
    )
    const send: Send = Effect.fnUntraced(function* (at, input) {
      const direct = yield* options.direct(at)
      const notice = yield* post(
        "/api/persistence/notices/record-intent",
        {
          owner,
          scope,
          key: input.key,
          target: {
            connectionId: at.connection,
            threadId: at.thread,
            direct: direct ?? null,
          },
          text: redact(input.text),
          mode: "Raise",
        },
        Notice,
      )
      yield* deliver(notice).pipe(
        Effect.catch(() =>
          Effect.logWarning(
            "Cloud notices await persistence or delivery acknowledgement",
          ),
        ),
      )
    }, mutex.withPermits(1))
    yield* safeFlush.pipe(
      Effect.andThen(Effect.sleep("2 seconds")),
      Effect.forever,
      Effect.forkScoped,
    )
    const record = (mode: "Raise" | "Record", notice: Native.Notice) =>
      Effect.sync(() => {
        const clean = { ...notice, text: redact(notice.text) }
        live.set(notice.key, clean.text)
        pending.set(notice.key, { mode, notice: clean })
        clears.delete(notice.key)
      }).pipe(Effect.andThen(safeFlush))
    const service = Native.Notices.of({
      raise: (notice) => record("Raise", notice),
      record: (notice) => record("Record", notice),
      clear: (key) =>
        Effect.sync(() => {
          live.delete(key)
          pending.delete(key)
          clears.add(key)
        }).pipe(Effect.andThen(safeFlush)),
      arrived: (at) =>
        Effect.sync(() => {
          destination = { connection: at.connection, thread: at.thread }
        }).pipe(Effect.andThen(safeFlush)),
      problems: () => [...live.values()],
      held: Effect.gen(function* () {
        const items: Array<string> = []
        for (const connection of options.connections()) {
          for (const phase of [
            "Pending",
            "Reserved",
            "Delivered",
            "NotDelivered",
            "Unknown",
            "Suppressed",
          ]) {
            for (const notice of yield* list(connection, phase)) {
              if (notice.holds && Native.isTableKey(notice.key))
                items.push(notice.text)
            }
          }
        }
        return items
      }),
      announce: () => Effect.undefined,
    })
    return { service, flush, send }
  },
)
