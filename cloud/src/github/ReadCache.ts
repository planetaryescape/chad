import { Context, Effect, Layer, Option, Schema } from "effect"
import { GitHubCacheStore, type CacheKind } from "./ReadCacheStore.ts"

export const BypassGitHubCache = Context.Reference<boolean>(
  "chad/github/BypassCache",
  { defaultValue: () => false },
)

export class GitHubReadCache extends Context.Service<
  GitHubReadCache,
  {
    readonly read: <A, E, R>(
      kind: CacheKind,
      key: string,
      schema: Schema.ConstraintDecoder<A>,
      load: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>
  }
>()("chad/github/ReadCache") {
  static readonly make = Effect.gen(function* () {
    const store = yield* GitHubCacheStore
    const cacheFailure = Effect.logWarning("GitHub read cache unavailable")
    return GitHubReadCache.of({
      read: Effect.fn("GitHub.cache")(function* (kind, key, schema, load) {
        const bypass = yield* BypassGitHubCache
        if (bypass)
          yield* store
            .remove(kind, key)
            .pipe(Effect.catchTag("GitHubCacheUnavailable", () => cacheFailure))
        const value = bypass
          ? Option.none<unknown>()
          : yield* store
              .get(kind, key)
              .pipe(
                Effect.catchTag("GitHubCacheUnavailable", () =>
                  cacheFailure.pipe(Effect.as(Option.none<unknown>())),
                ),
              )
        let resultKind = Option.isSome(value) ? "hit" : "miss"
        if (bypass) resultKind = "bypass"
        yield* Effect.annotateCurrentSpan({
          "github.cache.kind": kind,
          "github.cache.result": resultKind,
        })
        if (Option.isSome(value)) {
          const decoded = Schema.decodeUnknownOption(schema)(value.value)
          if (Option.isSome(decoded)) return decoded.value
          yield* Effect.annotateCurrentSpan("github.cache.result", "invalid")
          yield* cacheFailure
          yield* store
            .remove(kind, key)
            .pipe(Effect.catchTag("GitHubCacheUnavailable", () => Effect.void))
        }
        const result = yield* load
        yield* store
          .set(kind, key, result)
          .pipe(Effect.catchTag("GitHubCacheUnavailable", () => cacheFailure))
        return result
      }),
    })
  })

  static readonly layer = Layer.effect(this, this.make)
}
