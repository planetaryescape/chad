import { Deferred, Effect, Exit, FileSystem, Schema } from "effect"
import * as Connections from "../Connections.ts"
import * as Repo from "../Repo.ts"
import * as Rpcs from "../Rpcs.ts"
import * as Apply from "../daemon/Apply.ts"
import type * as Chats from "../daemon/Chats.ts"
import * as Commands from "../daemon/Connections.ts"
import * as Queue from "../daemon/Queue.ts"
import type * as Server from "../daemon/Server.ts"
import type { Volume } from "../daemon/Volume.ts"
import type { Config } from "./Config.ts"
import * as RemoteHttp from "./RemoteHttp.ts"

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
export const Status = Schema.Struct({
  recent: Rpcs.Recent.members[0],
  timers: Schema.Array(
    Schema.Struct({ plugin: Schema.String, count: Count, overdue: Count }),
  ),
})

export const make = Effect.fn("CloudExecutor.Admin.make")(function* (options: {
  readonly config: Config
  readonly workspaceId?: string
  readonly volume: Volume
  readonly state: Server.State
  readonly timezone?: () => string
  readonly validateConnections?: (
    connections: ReadonlyArray<Connections.Connection>,
  ) => Effect.Effect<void, Connections.Rejected>
  readonly running?: Pick<Chats.Running<never>, "list" | "set">
  readonly apply: Omit<
    Parameters<typeof Apply.make>[0],
    "queue" | "drop" | "timers" | "purgeTimers"
  >
}) {
  const { state, volume, running } = options
  const request = yield* RemoteHttp.make(options.config)
  const workspace =
    options.workspaceId === undefined
      ? {}
      : { workspaceId: options.workspaceId }
  const queue = Queue.make()
  const status = Effect.suspend(() =>
    request(
      "/api/admin/machine/status",
      { ...workspace, timezone: options.timezone?.() ?? "UTC" },
      Status,
    ),
  )
  const repository = yield* Apply.make({
    ...options.apply,
    queue,
    drop: (plugin) =>
      request(
        "/api/admin/machine/drop-plugin",
        { ...workspace, plugin },
        Schema.Struct({ keys: Schema.NullOr(Count) }),
      ).pipe(
        Effect.map(({ keys }) => keys ?? undefined),
        Effect.orDie,
      ),
    timers: status.pipe(
      Effect.map(({ timers }) => timers),
      Effect.orDie,
    ),
    purgeTimers: (plugin) =>
      request(
        "/api/admin/machine/purge-timers",
        { ...workspace, plugin },
        Schema.Struct({ count: Count }),
      ).pipe(
        Effect.map(({ count }) => count),
        Effect.orDie,
      ),
  })
  const context = yield* Effect.context<
    | Effect.Services<ReturnType<typeof Connections.check>>
    | Effect.Services<ReturnType<typeof Repo.state>>
    | FileSystem.FileSystem
  >()
  let connections = yield* Connections.read(volume.data)
  state.connections = Connections.listed(connections)
  const changed = Effect.fnUntraced(function* (
    change: Connections.Change,
    application: string | undefined,
    guard: () => boolean,
  ) {
    if (!guard()) return yield* new Commands.Stale()
    if (running === undefined)
      return yield* new Connections.Rejected({
        reason: "executor-only",
        subject: change.name,
        detail: "",
      })
    if (change._tag === "ChannelAdd" || change._tag === "ChannelRemove")
      return yield* new Connections.Rejected({
        reason: "cloud-policy",
        subject: change.name,
        detail: "",
      })
    const next = yield* Connections.apply(connections, change)
    if (next.changed) {
      if (options.validateConnections !== undefined)
        yield* options.validateConnections(next.connections)
      yield* Effect.gen(function* () {
        if (change._tag === "Remove") {
          yield* request(
            "/api/admin/machine/forget-connection",
            { ...workspace, connection: change.name },
            Schema.Null,
          ).pipe(
            Effect.mapError(
              () =>
                new Connections.Rejected({
                  reason: "unreadable",
                  subject: change.name,
                  detail: "Cloud connection state could not be removed",
                }),
            ),
          )
        }
        yield* Connections.write(volume.data, next.connections).pipe(
          Effect.mapError(
            () =>
              new Connections.Rejected({
                reason: "unreadable",
                subject: change.name,
                detail: "Connection file could not be written",
              }),
          ),
        )
        connections = next.connections
        state.connections = Connections.listed(connections)
        yield* running.set(next.connections)
        if (
          change._tag === "Remove" ||
          change._tag === "OwnerAdd" ||
          change._tag === "OwnerRemove"
        )
          yield* repository.owners(change._tag !== "OwnerAdd")
      }).pipe(Effect.uninterruptible)
    }
    return {
      changed: next.changed,
      ...(application === undefined ? {} : { application }),
      ...(change._tag === "OwnerAdd" || change._tag === "OwnerRemove"
        ? { policyGrantRequired: true }
        : {}),
    }
  })
  const run = (
    change: Connections.Change,
    caller: string,
    guard: () => boolean,
  ) =>
    Effect.gen(function* () {
      const application =
        running === undefined
          ? undefined
          : (yield* Connections.prepare(connections, change)).application
      return yield* queue.run(changed(change, application, guard))
    }).pipe(
      Effect.onExit((exit) => {
        if (Exit.isSuccess(exit))
          return Queue.ran(
            Connections.commandOf(change),
            caller,
            exit.value.changed ? "changed" : "unchanged",
            { connection: change.name },
          )
        const error = Exit.findErrorOption(exit)
        if (error._tag === "None") return Effect.void
        return Queue.ran(Connections.commandOf(change), caller, "refused", {
          connection: change.name,
          reason: error.value._tag === "Stale" ? "stale" : error.value.reason,
        })
      }),
      Effect.provide(context),
    )
  const commands: Commands.Commands = {
    change: (change, caller) =>
      run(change, caller, () => true).pipe(
        Effect.catchTag("Stale", Effect.die),
      ),
    guarded: run,
    list: Effect.sync(() => Connections.listed(connections)),
    check: (name) =>
      Effect.suspend(() =>
        Connections.check(connections, volume.data, name),
      ).pipe(Effect.provide(context)),
  }
  state.recent = status.pipe(Effect.map(({ recent }) => recent))
  state.held = options.apply.notices.held
  state.timers = status.pipe(Effect.map(({ timers }) => timers))
  state.repositoryState = Repo.state(volume.repo).pipe(
    Effect.map((facts) => ({ safe: repository.safe(), ...facts })),
    Effect.provide(context),
  )
  state.plugins = options.apply.plugins.status
  state.skipped = options.apply.plugins.skipped
  state.off = () => [...repository.off()].sort()
  state.hiding = repository.hiding
  state.mcp = options.apply.mcp.report
  state.open = options.apply.mcp.open
  state.abandon = Effect.andThen(
    options.apply.plugins.abandon,
    options.apply.mcp.abandon,
  )
  yield* Deferred.succeed(state.queue, queue)
  yield* Deferred.succeed(state.repository, repository)
  yield* Deferred.succeed(state.commands, commands)
  return repository
})
