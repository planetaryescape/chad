import { createHash } from "node:crypto"
import { Context, Effect, Layer, Schema } from "effect"
import * as M from "./Model.ts"

export const maxBytes = 25 * 1024 * 1024
export const Media = Schema.Struct({
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: maxBytes })),
})
export type Media = typeof Media.Type
export const Address = Schema.Struct({
  workspaceId: M.Identifier,
  id: M.Identifier,
  reservationId: M.Identifier,
  media: Media,
})
type Address = typeof Address.Type
const failure = () => new M.PersistenceError({ reason: "storage" })
const platform = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: failure })
const key = (address: Address) =>
  "attachments/" +
  createHash("sha256")
    .update(
      JSON.stringify([
        address.workspaceId,
        address.id,
        address.reservationId,
        address.media.sha256,
      ]),
    )
    .digest("hex")

/** Private immutable objects. Execution and connector authority stay in ChatOperations. */
export class ChatMediaStorage extends Context.Service<
  ChatMediaStorage,
  {
    readonly put: (
      address: Address,
      body: ReadableStream<Uint8Array>,
    ) => Effect.Effect<void, M.PersistenceError>
    readonly verify: (
      address: Address,
    ) => Effect.Effect<void, M.PersistenceError>
    readonly content: (
      address: Address,
    ) => Effect.Effect<ReadableStream<Uint8Array>, M.PersistenceError>
  }
>()("chad/cloud/persistence/ChatMediaStorage") {
  static readonly unavailable = Layer.succeed(ChatMediaStorage, {
    put: () => Effect.fail(failure()),
    verify: () => Effect.fail(failure()),
    content: () => Effect.fail(failure()),
  })

  static readonly r2 = (bucket: R2Bucket | undefined) => {
    if (bucket === undefined) return ChatMediaStorage.unavailable
    const matches = (object: R2Object | null, address: Address) =>
      object !== null &&
      object.size === address.media.bytes &&
      object.customMetadata?.sha256 === address.media.sha256 &&
      object.checksums.sha256 !== undefined &&
      Array.from(new Uint8Array(object.checksums.sha256), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("") === address.media.sha256
    const verify = Effect.fn("ChatMediaStorage.verify")(function* (
      address: Address,
    ) {
      const object = yield* platform(() => bucket.head(key(address)))
      if (!matches(object, address)) return yield* failure()
    })
    return Layer.succeed(ChatMediaStorage, {
      put: Effect.fn("ChatMediaStorage.put")(function* (raw, body) {
        const address = yield* M.decode(Address, raw)
        yield* platform(async () => {
          const fixed = new FixedLengthStream(address.media.bytes)
          const controller = new AbortController()
          const copied = Promise.allSettled([
            body.pipeTo(fixed.writable, { signal: controller.signal }),
          ])
          try {
            const object = await bucket.put(key(address), fixed.readable, {
              onlyIf: { etagDoesNotMatch: "*" },
              sha256: address.media.sha256,
              customMetadata: { sha256: address.media.sha256 },
              httpMetadata: { contentType: "application/octet-stream" },
            })
            if (object === null) controller.abort()
            const [completion] = await copied
            if (object !== null && completion?.status === "rejected")
              throw completion.reason
          } catch (error) {
            controller.abort()
            await copied
            throw error
          }
        })
        yield* verify(address)
      }),
      verify,
      content: Effect.fn("ChatMediaStorage.content")(function* (address) {
        const object = yield* platform(() => bucket.get(key(address)))
        if (object === null || !matches(object, address))
          return yield* failure()
        return object.body
      }),
    })
  }
}
