import { Effect, Schema } from "effect"
import type { Config } from "./Config.ts"
import { Address, Session } from "./PluginTurns.ts"
import { Id, type ExecutionRef } from "./Protocol.ts"
import * as RemoteHttp from "./RemoteHttp.ts"
import * as W from "./Wire.ts"

const ResetClaim = Schema.Struct({
  ...Address.fields,
  sessionId: Id,
  operationId: Id,
  cursor: Schema.optionalKey(Id),
})
const Claimed = Schema.Struct({ claimed: Schema.Boolean })
const Claim = Schema.Struct({
  ...Address.fields,
  eventId: Schema.NonEmptyString.check(Schema.isMaxLength(1024)),
  command: Schema.Literals(["status", "model", "safe", "mention"]),
})
const ContinueSecret = Schema.Struct({
  ...Address.fields,
  eventId: Schema.NonEmptyString.check(Schema.isMaxLength(1024)),
  name: Schema.String,
  tag: Id,
  reloaded: Schema.Boolean,
})
const SecretResult = Schema.Union([
  Schema.Struct({ accepted: Schema.Literal(false) }),
  Schema.Struct({ accepted: Schema.Literal(true), request: W.Request }),
])
const ResetResult = Schema.Struct({
  claimed: Schema.Boolean,
  next: Schema.NullOr(Id),
  entries: Schema.Array(
    Schema.Struct({
      sessionId: Id,
      previousSessionId: Id,
      operationId: Id,
      claimed: Schema.Boolean,
    }),
  ),
})

export const make = Effect.fn("CloudExecutor.CommandState.make")(function* (
  config: Config,
) {
  const request = yield* RemoteHttp.make(config)
  return {
    mention: (execution: ExecutionRef) =>
      request(
        "/api/connections/commands/mention",
        { execution },
        Schema.Struct({ summary: Schema.String }),
      ).pipe(Effect.map(({ summary }) => summary)),
    authorize: (execution: ExecutionRef) =>
      request(
        "/api/connections/commands/authorize",
        { execution },
        Schema.Struct({ authorized: Schema.Literal(true) }),
      ).pipe(Effect.asVoid),
    claim: (input: typeof Claim.Type) =>
      request("/api/connections/commands/claim", input, Claimed).pipe(
        Effect.map(({ claimed }) => claimed),
      ),
    current: (input: typeof Address.Type) =>
      request(
        "/api/connections/current",
        input,
        Schema.Struct({
          session: Schema.NullOr(Session),
        }),
      ).pipe(Effect.map(({ session }) => session)),
    continueSecret: (input: typeof ContinueSecret.Type) =>
      request("/api/connections/commands/continue-secret", input, SecretResult),
    claimReset: (input: typeof ResetClaim.Type) =>
      request("/api/connections/commands/claim-reset", input, ResetResult),
  }
})
