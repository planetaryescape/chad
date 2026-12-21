import {
  Cache,
  Clock,
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  Schema,
} from "effect"

export type CacheKind = "identity" | "overview"

export class CacheUnavailable extends Schema.TaggedError<CacheUnavailable>()(
  "GitHubCacheUnavailable",
  {},
) {}

const lifetime = { identity: 300, overview: 30 }
const cacheOperation = Effect.fnUntraced(function* <A>(
  operation: () => PromiseLike<A>,
) {
  return yield* Effect.tryPromise({
    try: operation,
    catch: () => new CacheUnavailable(),
  }).pipe(
    Effect.timeout("1 second"),
    Effect.mapError(() => new CacheUnavailable()),
  )
})

export class GitHubCacheStore extends Context.Service<
  GitHubCacheStore,
  {
    readonly get: (
      kind: CacheKind,
      key: string,
    ) => Effect.Effect<Option.Option<unknown>, CacheUnavailable>
    readonly set: (
      kind: CacheKind,
      key: string,
      value: unknown,
    ) => Effect.Effect<void, CacheUnavailable>
    readonly remove: (
      kind: CacheKind,
      key: string,
    ) => Effect.Effect<void, CacheUnavailable>
  }
>()("chad/github/CacheStore") {
  static readonly memory = Layer.effect(
    this,
    Effect.gen(function* () {
      const stores = {
        identity: yield* Cache.make({
          capacity: 4,
          timeToLive: Duration.seconds(lifetime.identity),
          lookup: (_key: string) => Effect.succeed(Option.none<unknown>()),
        }),
        overview: yield* Cache.make({
          capacity: 8,
          timeToLive: Duration.seconds(lifetime.overview),
          lookup: (_key: string) => Effect.succeed(Option.none<unknown>()),
        }),
      }
      return GitHubCacheStore.of({
        get: Effect.fn("GitHubCacheStore.get")(function* (kind, key) {
          return Option.flatten(yield* Cache.getOption(stores[kind], key))
        }),
        set: Effect.fn("GitHubCacheStore.set")(function* (kind, key, value) {
          const clock = yield* Clock.Clock
          // Cache.set retains its fiber context; never retain request services or tracing.
          yield* Cache.set(stores[kind], key, Option.some(value)).pipe(
            Effect.updateContext((_context: Context.Context<never>) =>
              Context.make(Clock.Clock, clock),
            ),
          )
        }),
        remove: Effect.fn("GitHubCacheStore.remove")(function* (kind, key) {
          yield* Cache.invalidate(stores[kind], key)
        }),
      })
    }),
  )

  static readonly cloudflare = (
    storage: Pick<CacheStorage, "open">,
    origin: string,
  ) =>
    Layer.effect(
      this,
      Effect.gen(function* () {
        const cache = yield* cacheOperation(() =>
          storage.open("chad-private-github-v1"),
        ).pipe(Effect.option)
        const request = Effect.fnUntraced(function* (
          kind: CacheKind,
          key: string,
        ) {
          const digest = yield* Effect.tryPromise({
            try: () =>
              crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)),
            catch: () => new CacheUnavailable(),
          })
          const hash = Array.from(new Uint8Array(digest), (byte) =>
            byte.toString(16).padStart(2, "0"),
          ).join("")
          return new Request(
            `${origin}/.chad-private/github-cache/${kind}/${hash}`,
          )
        })
        return GitHubCacheStore.of({
          get: Effect.fn("GitHubCacheStore.get")(function* (kind, key) {
            if (Option.isNone(cache)) return yield* new CacheUnavailable()
            const lookup = yield* request(kind, key)
            const value = yield* cacheOperation(() => cache.value.match(lookup))
            if (value === undefined) return Option.none()
            return Option.some(
              yield* cacheOperation((): Promise<unknown> => value.json()),
            )
          }),
          set: Effect.fn("GitHubCacheStore.set")(function* (kind, key, value) {
            if (Option.isNone(cache)) return yield* new CacheUnavailable()
            const lookup = yield* request(kind, key)
            yield* cacheOperation(
              // This response is internal to the named namespace, never an HTTP response.
              () =>
                cache.value.put(
                  lookup,
                  Response.json(value, {
                    headers: {
                      "cache-control": `public, max-age=${lifetime[kind]}`,
                    },
                  }),
                ),
            )
          }),
          remove: Effect.fn("GitHubCacheStore.remove")(function* (kind, key) {
            if (Option.isNone(cache)) return yield* new CacheUnavailable()
            const lookup = yield* request(kind, key)
            yield* cacheOperation(() => cache.value.delete(lookup))
          }),
        })
      }),
    )
}
