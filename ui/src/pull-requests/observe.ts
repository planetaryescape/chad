import { Mount } from "@effect/ui"
import { Effect, Queue, Schema, Stream } from "effect"

export const ObserveLoadMore = Mount.makeStream(
  "ObserveLoadMore",
  { args: { cursor: Schema.String } },
  (node: HTMLElement, initial, changes) =>
    Stream.callback<string>(
      Effect.fn("PullRequests.observeLoadMore")(function* (queue) {
        if (typeof IntersectionObserver === "undefined") return
        let cursor = initial.cursor
        let lastEmitted: string | null = null
        let intersecting = false
        const maybeEmit = () => {
          if (intersecting && cursor !== "" && lastEmitted !== cursor) {
            lastEmitted = cursor
            Queue.offerUnsafe(queue, cursor)
          }
        }
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const observer = new IntersectionObserver(
              (entries) => {
                intersecting = entries.some((entry) => entry.isIntersecting)
                maybeEmit()
              },
              { rootMargin: "360px 0px" },
            )
            observer.observe(node)
            return observer
          }),
          (observer) => Effect.sync(() => observer.disconnect()),
        )
        yield* changes.pipe(
          Stream.runForEach((next) =>
            Effect.sync(() => {
              cursor = next.cursor
              maybeEmit()
            }),
          ),
        )
      }),
    ),
)
