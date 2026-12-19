import { Context, Effect, Schema } from "effect"
import * as P from "../execution/Protocol.ts"
import { TimerError, type Definition, type Run } from "./TimerProtocol.ts"
import type { GateIdentity } from "../import/Gate.ts"
import type { Target } from "./TimerTargetsD1.ts"

export const BackgroundScope = Schema.Struct({
  workspaceId: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
  connectionId: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
  actorId: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
  plugin: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
})
export type BackgroundScope = typeof BackgroundScope.Type

export class TimerAuthority extends Context.Service<
  TimerAuthority,
  {
    readonly resolveCronTarget: (
      machineId: P.MachineId,
      scope: BackgroundScope,
      timerName: string,
      sourceThread: string,
    ) => Effect.Effect<
      P.Session & { readonly target: typeof Target.Type },
      TimerError
    >
    readonly authorizeCronTimer: (
      machineId: P.MachineId,
      scope: BackgroundScope,
      timerName: string,
    ) => Effect.Effect<void, TimerError>
    readonly authorizeCronCommand: (
      machineId: P.MachineId,
      scope: BackgroundScope,
      timerName: string,
      command:
        | { readonly _tag: "Save"; readonly definition: Definition }
        | { readonly _tag: "Queue"; readonly run: Run },
    ) => Effect.Effect<void, TimerError>
    readonly resolveImportTarget: (
      machineId: P.MachineId,
      plugin: string,
      target: typeof Target.Type,
      identity: GateIdentity,
    ) => Effect.Effect<P.Session, TimerError>
    readonly resolveCanonical: (
      machineId: P.MachineId,
      threadId: typeof P.ThreadId.Type,
      capability: { readonly plugin: string; readonly mention: string | null },
    ) => Effect.Effect<
      {
        readonly threadId: typeof P.ThreadId.Type
        readonly sessionId: P.SessionId
      },
      TimerError
    >
    readonly authorizeBackground: (
      machineId: P.MachineId,
      scope: BackgroundScope,
      threadIds: ReadonlyArray<typeof P.ThreadId.Type>,
    ) => Effect.Effect<ReadonlyArray<typeof P.ThreadId.Type>, TimerError>
  }
>()("chad/cloud/entities/TimerAuthority") {}
