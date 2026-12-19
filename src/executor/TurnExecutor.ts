import { Context, Effect, Schema } from "effect"
import type * as P from "./Protocol.ts"
import type * as W from "./Wire.ts"

export class TurnError extends Schema.TaggedError<TurnError>()(
  "LocalTurnError",
  {
    reason: Schema.Literals([
      "Unavailable",
      "Interrupted",
      "InvalidHistory",
      "UnsupportedHistory",
    ]),
  },
) {}

export interface Authority {
  readonly beforeAction: Effect.Effect<void, P.CloudError>
  readonly checkpoint: (event: P.Event) => Effect.Effect<void, P.CloudError>
  readonly controls: Effect.Effect<typeof W.Controls.Type, P.CloudError>
  readonly acknowledge: (
    operationId: string,
  ) => Effect.Effect<void, P.CloudError>
}

export class TurnExecutor extends Context.Service<
  TurnExecutor,
  {
    readonly run: (
      execution: P.ExecutionRef,
      snapshot: P.Snapshot,
      authority: Authority,
    ) => Effect.Effect<P.Outcome, P.CloudError | TurnError>
  }
>()("chad/executor/TurnExecutor") {}
