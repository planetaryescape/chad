import { Query } from "@effect/ui"
import { Context, Effect, Queue, Stream } from "effect"

export const InitialWindowFocus = Context.Reference<() => boolean>(
  "chad-ui/InitialWindowFocus",
  {
    defaultValue: () => () =>
      typeof document === "undefined" || document.hasFocus(),
  },
)

export const browserVisibility = Stream.unwrap(
  Effect.gen(function* () {
    const visibility = yield* Query.Visibility
    const focused = (yield* InitialWindowFocus)()
    return Stream.callback<{
      readonly visible: boolean
      readonly focused: boolean
    }>(
      Effect.fnUntraced(function* (queue) {
        yield* Queue.offer(queue, { visible: visibility.get(), focused })
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            visibility.subscribe((visible) => {
              Queue.offerUnsafe(queue, { visible, focused })
            }),
          ),
          (unsubscribe) => Effect.sync(unsubscribe),
        )
      }),
    )
  }),
)
