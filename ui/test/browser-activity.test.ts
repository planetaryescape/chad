import { Query } from "@effect/ui"
import { expect, it } from "@effect/vitest"
import { Effect, Queue, Stream } from "effect"
import {
  browserVisibility,
  InitialWindowFocus,
} from "../src/lifecycle/browser-activity.ts"

it.effect(
  "releases the browser visibility listener with its owning scope",
  () =>
    Effect.gen(function* () {
      const listeners = new Set<(value: boolean) => void>()
      const registered = yield* Queue.unbounded<void>()
      const values = yield* Queue.unbounded<{
        readonly visible: boolean
        readonly focused: boolean
      }>()
      const visibility: Query.Signal = {
        get: () => true,
        subscribe: (listener) => {
          listeners.add(listener)
          Queue.offerUnsafe(registered, undefined)
          return () => {
            listeners.delete(listener)
          }
        },
      }
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* browserVisibility.pipe(
            Stream.runForEach((value) => Queue.offer(values, value)),
            Effect.provideService(Query.Visibility, visibility),
            Effect.provideService(InitialWindowFocus, () => false),
            Effect.forkScoped,
          )
          yield* Queue.take(registered)
          expect(listeners.size).toBe(1)
          expect(yield* Queue.take(values)).toEqual({
            visible: true,
            focused: false,
          })
          for (const listener of listeners) listener(false)
          expect(yield* Queue.take(values)).toEqual({
            visible: false,
            focused: false,
          })
        }),
      )
      expect(listeners.size).toBe(0)
    }),
)
