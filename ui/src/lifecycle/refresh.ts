import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"

export const RefreshProps = Schema.Struct({
  active: Schema.optionalKey(Schema.Boolean),
})

export const refreshPolicy = Object.freeze({
  staleTime: 0,
  refetchInterval: "30 seconds",
})

export const retainedResult = <A, E>(
  current: AsyncResult.AsyncResult<A, E>,
  retained: AsyncResult.AsyncResult<A, E>,
) => (AsyncResult.isInitial(current) ? retained : current)
