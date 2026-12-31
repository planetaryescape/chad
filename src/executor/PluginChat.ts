import { Effect, Option, Stream } from "effect"
import { ChatError } from "effect/chat"
import { CurrentSession } from "../Session.ts"
import type { Target } from "../cloud-connectors/ChatOperation.ts"
import type { ChatService } from "../daemon/Chats.ts"
import type { Binding } from "./ActiveExecution.ts"
import type * as RemoteChat from "./Chat.ts"
import type { CloudError } from "./Protocol.ts"

/** Resolves each plugin call in its calling turn, never in the plugin's build fiber. */
export const make = (options: {
  readonly bind: Effect.Success<ReturnType<typeof RemoteChat.make>>
  readonly current: Effect.Effect<Binding, CloudError>
  readonly target: (binding: Binding) => typeof Target.Type | undefined
  /** Explicit legacy background authority, separate from any active turn. */
  readonly background: ChatService
}): ChatService => {
  const resolve = Effect.gen(function* () {
    const current = yield* Effect.serviceOption(CurrentSession)
    if (Option.isNone(current)) return options.background
    const binding = yield* options.current
    const target = options.target(binding)
    if (target === undefined) return yield* new ChatError.Forbidden({})
    return options.bind(
      binding.execution,
      target,
      binding.authority.beforeAction,
    )
  })
  const denied = (op: string) =>
    new ChatError.ChatError({
      platform: "discord",
      op,
      reason: new ChatError.Forbidden({}),
    })
  const route = <A>(
    op: string,
    call: (chat: ChatService) => Effect.Effect<A, ChatError.ChatError>,
  ) =>
    resolve.pipe(
      Effect.mapError(() => denied(op)),
      Effect.flatMap(call),
    )
  const stream = <A>(
    op: string,
    call: (chat: ChatService) => Stream.Stream<A, ChatError.ChatError>,
  ) =>
    Stream.unwrap(
      resolve.pipe(
        Effect.mapError(() => denied(op)),
        Effect.map(call),
      ),
    )
  return {
    post: (thread, content) =>
      route("post", (chat) => chat.post(thread, content)),
    edit: (thread, id, content) =>
      route("edit", (chat) => chat.edit(thread, id, content)),
    delete: (thread, id) => route("delete", (chat) => chat.delete(thread, id)),
    fetchMessage: (thread, id) =>
      route("fetchMessage", (chat) => chat.fetchMessage(thread, id)),
    getThread: (thread) => route("getThread", (chat) => chat.getThread(thread)),
    opener: (thread) => route("opener", (chat) => chat.opener(thread)),
    history: (thread, input) =>
      stream("history", (chat) => chat.history(thread, input)),
    download: (thread, attachment, input) =>
      stream("download", (chat) => chat.download(thread, attachment, input)),
    descriptor: (platform) =>
      route("descriptor", (chat) => chat.descriptor(platform)),
    startThread: (thread, id, input) =>
      route("startThread", (chat) => chat.startThread(thread, id, input)),
    getUser: (platform, id, input) =>
      route("getUser", (chat) => chat.getUser(platform, id, input)),
    followUp: (deferred, content) =>
      route("followUp", (chat) => chat.followUp(deferred, content)),
  }
}
