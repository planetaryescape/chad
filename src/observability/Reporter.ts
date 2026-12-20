import { Cause, Context, Effect } from "effect"
import * as Failed from "../daemon/Failed.ts"
import * as Logger from "../daemon/Logger.ts"

/** Closed, identity-free vocabulary. The SDK never receives a cause or application object. */
export type Boundary = "daemon" | "turn" | "timer-rearm" | "skill-hashes"
export type Code = "defect" | "internal"
export interface Reporter {
  readonly capture: (boundary: Boundary, code: Code) => string | undefined
  readonly close: () => Promise<void>
}
export const disabled: Reporter = {
  capture: () => undefined,
  close: () => Promise.resolve(),
}
export const Current = Context.Reference<Reporter>(
  "chad/observability/Reporter",
  { defaultValue: () => disabled },
)

/** Only the terminal owner calls this; it neither handles nor changes the original failure. */
export const report = Effect.fnUntraced(
  function* (boundary: Boundary, code: Code) {
    const reporter = yield* Current
    // Exporters are best effort, including implementations supplied by embedders.
    const incident = yield* Effect.try(() =>
      reporter.capture(boundary, code),
    ).pipe(Effect.orElseSucceed(() => undefined))
    if (incident !== undefined) {
      yield* Logger.event(
        "incident.captured",
        "An internal incident was queued",
        {
          incident,
          boundary,
          code,
        },
      )
    }
  },
  Effect.ignoreCause({ log: false }),
)

/** Auth/model errors can be carried as defects too. Their established classification wins. */
export const reportCause = (boundary: Boundary, cause: Cause.Cause<unknown>) =>
  Effect.suspend(() => {
    if (
      Cause.hasInterruptsOnly(cause) ||
      Failed.classify(cause)._tag !== "Internal"
    ) {
      return Effect.void
    }
    if (cause.reasons.some((reason) => reason._tag === "Die")) {
      return report(boundary, "defect")
    }
    return Effect.void
  }).pipe(Effect.ignoreCause({ log: false }))
