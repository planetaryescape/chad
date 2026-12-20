import { DateTime, Effect, Layer, Option, Schema, type Scope } from "effect"
import { ChatThread } from "effect/chat"
import type { KeyValueStore } from "effect/persistence"
import type { Connection } from "../Connections.ts"
import type * as PublicSession from "../Session.ts"
import * as Connector from "../cloud-connectors/Client.ts"
import * as Attachments from "../daemon/Attachments.ts"
import type { Chats } from "../daemon/Chats.ts"
import * as Post from "../daemon/Post.ts"
import * as Clanka from "./Clanka.ts"
import * as Native from "./Native.ts"
import * as P from "./Protocol.ts"
import * as NativeState from "./NativeState.ts"
import type { Progress } from "./Progress.ts"
import { TurnError } from "./TurnExecutor.ts"

const ThreadSource = Schema.Struct({
  connection: Connector.ChatSource.fields.connection,
  platform: Connector.ChatSource.fields.platform,
  threadId: Connector.ChatSource.fields.threadId,
  actorId: Connector.ChatSource.fields.actorId,
})
export const TimerTarget = Schema.Struct({
  canonical: Schema.NonEmptyString,
  source: ThreadSource,
})
const TimerPayload = Schema.TaggedStruct("Plugin", {
  plugin: Schema.NonEmptyString,
  input: Schema.Struct({
    name: Schema.NonEmptyString,
    thread: Schema.NonEmptyString,
    label: Schema.String,
    scheduledAt: Schema.optionalKey(Schema.Number),
  }),
})
const PluginPayload = Schema.TaggedStruct("Plugin", {
  plugin: Schema.NonEmptyString,
  input: Schema.Struct({
    label: Schema.String,
    source: Connector.ChatSource,
  }),
})
const StateSource = Schema.Struct({
  version: Schema.Literal(1),
  targetChatSource: Connector.ChatSource,
})

export const buildNativeState = Effect.fnUntraced(function* (
  execution: P.ExecutionRef,
  snapshot: P.Snapshot,
  turn: PublicSession.Turn | undefined,
  draft: NativeState.Draft,
  target?: typeof ThreadSource.Type,
) {
  const imported = yield* NativeState.read(snapshot.nativeState)
  const preserved =
    snapshot.nativeState === undefined || snapshot.nativeState === null
      ? {}
      : yield* Schema.decodeUnknownEffect(
          Schema.Record(Schema.String, Schema.Json),
        )(snapshot.nativeState).pipe(
          Effect.mapError(() => new TurnError({ reason: "InvalidHistory" })),
        )
  const plugin = Schema.decodeUnknownOption(PluginPayload)(snapshot.payload)
  let source = [
    draft.lastSource,
    snapshot.metadata,
    Option.isSome(plugin) ? plugin.value.input.source : undefined,
    imported?.targetChatSource,
  ]
    .map((value) => Schema.decodeUnknownOption(Connector.ChatSource)(value))
    .find(Option.isSome)
  const last = draft.lastMessage
  const at =
    last === undefined ? undefined : DateTime.toEpochMillis(last.timestamp)
  const previousAt = imported?.lastMessageAt
  const previousId = imported?.lastMessageId
  const advances =
    at !== undefined &&
    last !== undefined &&
    (previousAt == null ||
      at > previousAt ||
      (at === previousAt &&
        (previousId == null ||
          last.id.length > previousId.length ||
          (last.id.length === previousId.length && last.id > previousId))))
  const previousSource = Schema.decodeUnknownOption(Connector.ChatSource)(
    imported?.targetChatSource,
  )
  if (
    !advances &&
    source !== undefined &&
    Option.isSome(previousSource) &&
    source.value.connection === previousSource.value.connection &&
    source.value.platform === previousSource.value.platform &&
    source.value.threadId === previousSource.value.threadId &&
    source.value.actorId === previousSource.value.actorId
  ) {
    source = previousSource
  }
  const actualTarget = source?.value ?? target
  const previousTarget =
    imported?.target === undefined || imported.target === null
      ? {}
      : yield* Schema.decodeUnknownEffect(
          Schema.Record(Schema.String, Schema.Json),
        )(imported.target).pipe(
          Effect.mapError(() => new TurnError({ reason: "InvalidHistory" })),
        )
  const state = {
    ...preserved,
    version: 1,
    sourceSessionId: imported?.sourceSessionId ?? execution.sessionId,
    ...(turn === undefined || imported?.thread !== undefined
      ? {}
      : { thread: ChatThread.toString(turn.session.thread) }),
    ...(turn === undefined || imported?.kind !== undefined
      ? {}
      : { kind: turn.session.kind }),
    chunks: draft.chunks,
    generation: draft.generation,
    fingerprint: draft.fingerprint,
    tasks: draft.tasks,
    ...(draft.taskRevision === undefined
      ? {}
      : { taskRevision: draft.taskRevision }),
    ...(draft.producerIncarnation === undefined
      ? {}
      : { producerIncarnation: draft.producerIncarnation }),
    lastMessageId:
      advances && last !== undefined
        ? last.id
        : (imported?.lastMessageId ?? null),
    lastMessageAt: advances ? at : (imported?.lastMessageAt ?? null),
    ...(source === undefined ? {} : { targetChatSource: source.value }),
    ...(actualTarget === undefined
      ? {}
      : {
          target: {
            ...previousTarget,
            connectionId: actualTarget.connection,
            threadId: ChatThread.toString(
              ChatThread.make(actualTarget.platform, actualTarget.threadId),
            ),
            actorId: actualTarget.actorId,
            machineId: execution.machine.machineId,
          },
        }),
  }
  return yield* Schema.decodeEffect(Schema.Json)(state).pipe(
    Effect.mapError(() => new TurnError({ reason: "InvalidHistory" })),
  )
})

export const authorizedChat = Effect.fnUntraced(function* (
  chats: Chats["Service"],
  connections: () => ReadonlyArray<Connection>,
  source: typeof ThreadSource.Type,
) {
  const connection = connections().find(
    (entry) => entry.name === source.connection,
  )
  if (
    connection?.kind !== "discord" ||
    !connection.owners.includes(source.actorId)
  )
    return yield* new P.CloudError({
      operation: "source-post",
      reason: "InvalidInput",
    })
  yield* chats.ready(connection.name)
  return yield* chats.get(connection.name)
})

export const readSteer = Effect.fnUntraced(function* (
  chats: Chats["Service"],
  connections: () => ReadonlyArray<Connection>,
  directory: string,
  text: string,
  metadata: Schema.Json | undefined,
) {
  if (metadata === undefined) return { text, message: undefined }
  const source = yield* Schema.decodeUnknownEffect(Connector.ChatSource)(
    metadata,
  ).pipe(Effect.mapError(() => new TurnError({ reason: "InvalidHistory" })))
  const chat = yield* authorizedChat(chats, connections, source)
  const thread = ChatThread.make(source.platform, source.threadId)
  const fetched = yield* chat
    .fetchMessage(thread, source.messageId)
    .pipe(Effect.mapError(() => new TurnError({ reason: "Unavailable" })))
  if (fetched.author.id !== source.actorId)
    return yield* new TurnError({ reason: "InvalidHistory" })
  const message = { ...fetched, text }
  const read = yield* Attachments.read({
    chat,
    format: yield* chats.format(source.connection),
    message,
    attachments: source.attachments,
    directory,
    asImages: false,
  })
  for (const notice of read.notices) yield* Post.post(chat, thread, notice)
  return { text: read.text, message }
})

export const prepareTurn = (options: {
  readonly chats: Chats["Service"]
  readonly connections: () => ReadonlyArray<Connection>
  readonly sources: Map<string, typeof TimerTarget.Type>
  readonly timerStores: ReadonlyMap<string, KeyValueStore.KeyValueStore>
  readonly reset?: (
    session: PublicSession.Session,
    marker: NonNullable<P.Snapshot["reset"]>,
    source: typeof ThreadSource.Type,
  ) => Effect.Effect<void, TurnError>
}) =>
  Effect.fnUntraced(function* (
    execution: P.ExecutionRef,
    snapshot: P.Snapshot,
    directory: string,
  ) {
    let source: typeof ThreadSource.Type
    let origin: PublicSession.Origin
    const timer = Schema.decodeUnknownOption(TimerPayload)(snapshot.payload)
    const plugin = Schema.decodeUnknownOption(PluginPayload)(snapshot.payload)
    if (Option.isSome(timer)) {
      const input = timer.value.input
      const kv = options.timerStores.get(timer.value.plugin)
      if (kv === undefined || snapshot.threadId !== input.thread)
        return yield* new TurnError({ reason: "InvalidHistory" })
      const stored = yield* kv
        .get(`native-timer-thread/${input.thread}`)
        .pipe(Effect.mapError(() => new TurnError({ reason: "Unavailable" })))
      const target =
        stored === undefined
          ? {
              canonical: input.thread,
              source: (yield* Schema.decodeUnknownEffect(StateSource)(
                snapshot.nativeState,
              ).pipe(
                Effect.mapError(
                  () => new TurnError({ reason: "InvalidHistory" }),
                ),
              )).targetChatSource,
            }
          : yield* Schema.decodeEffect(Schema.fromJsonString(TimerTarget))(
              stored,
            ).pipe(
              Effect.mapError(
                () => new TurnError({ reason: "InvalidHistory" }),
              ),
            )
      if (target.canonical !== snapshot.threadId)
        return yield* new TurnError({ reason: "InvalidHistory" })
      source = target.source
      origin = {
        _tag: "Plugin",
        plugin: timer.value.plugin,
        label: input.label,
        ...(input.scheduledAt === undefined
          ? { queuedFor: input.name }
          : {
              timer: {
                name: input.name,
                scheduledAt: DateTime.makeUnsafe(input.scheduledAt),
              },
            }),
      }
    } else if (Option.isSome(plugin)) {
      source = plugin.value.input.source
      origin = {
        _tag: "Plugin",
        plugin: plugin.value.plugin,
        label: plugin.value.input.label,
      }
    } else {
      const messageSource =
        snapshot.metadata === undefined
          ? (yield* Schema.decodeUnknownEffect(StateSource)(
              snapshot.nativeState,
            ).pipe(
              Effect.mapError(
                () => new TurnError({ reason: "InvalidHistory" }),
              ),
            )).targetChatSource
          : yield* Schema.decodeUnknownEffect(Connector.ChatSource)(
              snapshot.metadata,
            ).pipe(
              Effect.mapError(
                () => new TurnError({ reason: "InvalidHistory" }),
              ),
            )
      source = messageSource
      const chat = yield* authorizedChat(
        options.chats,
        options.connections,
        source,
      )
      const message = yield* chat
        .fetchMessage(
          ChatThread.make(source.platform, source.threadId),
          messageSource.messageId,
        )
        .pipe(Effect.mapError(() => new TurnError({ reason: "Unavailable" })))
      if (message.author.id !== source.actorId)
        return yield* new TurnError({ reason: "InvalidHistory" })
      origin = { _tag: "Message", message }
    }
    const chat = yield* authorizedChat(
      options.chats,
      options.connections,
      source,
    )
    const thread = ChatThread.make(source.platform, source.threadId)
    const info = yield* chat
      .getThread(thread)
      .pipe(Effect.mapError(() => new TurnError({ reason: "Unavailable" })))
    if (snapshot.threadId !== undefined)
      options.sources.set(execution.sessionId, {
        canonical: snapshot.threadId,
        source,
      })
    const turn = {
      id: execution.turnId,
      session: { id: execution.sessionId, thread, kind: info.kind, directory },
      origin,
      prompt: snapshot.prompt,
      startedAt:
        snapshot.startedAt == null
          ? yield* DateTime.now
          : DateTime.makeUnsafe(snapshot.startedAt),
      resumed: snapshot.resumed,
    } satisfies PublicSession.Turn
    if (snapshot.reset !== undefined) {
      if (options.reset === undefined)
        return yield* new TurnError({ reason: "InvalidHistory" })
      yield* options.reset(turn.session, snapshot.reset, source)
    }
    return turn
  })

export const layer = (
  config: Parameters<typeof Native.layer>[0],
  options: Parameters<typeof Native.layer>[1] & {
    readonly target?: (
      execution: P.ExecutionRef,
    ) => typeof ThreadSource.Type | undefined
    readonly progress?: (
      turn: PublicSession.Turn,
      snapshot: P.Snapshot,
    ) => Effect.Effect<Progress, TurnError | P.CloudError, Scope.Scope>
    readonly delivered?: (
      execution: Parameters<Clanka.LocalSession["Service"]["open"]>[0],
      snapshot: Parameters<Clanka.LocalSession["Service"]["open"]>[1],
      outcome: Parameters<Clanka.PreparedSession["redactOutcome"]>[0],
    ) => Effect.Effect<void, TurnError, Scope.Scope>
  },
) =>
  Layer.effect(
    Clanka.LocalSession,
    Effect.gen(function* () {
      const native = yield* Clanka.LocalSession
      return Clanka.LocalSession.of({
        open: Effect.fnUntraced(function* (execution, snapshot, authority) {
          const local = yield* native.open(execution, snapshot, authority)
          yield* authority.beforeAction
          const progress =
            local.publicTurn === undefined || options.progress === undefined
              ? undefined
              : yield* options.progress(local.publicTurn, snapshot)
          const draft = local.stateDraft
          return {
            ...local,
            observe: (part) =>
              Effect.andThen(
                local.observe?.(part) ?? Effect.void,
                progress?.observe(part) ?? Effect.void,
              ),
            ...(draft === undefined
              ? {}
              : {
                  nativeState: () =>
                    buildNativeState(
                      execution,
                      snapshot,
                      local.publicTurn,
                      draft(),
                      options.target?.(execution),
                    ),
                }),
            redactOutcome: Effect.fnUntraced(function* (outcome) {
              const redacted = yield* local.redactOutcome(outcome)
              yield* progress?.remove ?? Effect.void
              yield* Effect.scoped(
                options.delivered?.(execution, snapshot, redacted) ??
                  Effect.void,
              )
              return redacted
            }),
          }
        }),
      })
    }),
  ).pipe(Layer.provideMerge(Native.layer(config, options)))
