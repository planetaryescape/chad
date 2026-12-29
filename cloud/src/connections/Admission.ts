import { Context, Effect, Schema } from "effect"
import type { Failure } from "../execution/Errors.ts"
import * as P from "../execution/Protocol.ts"
import { ConnectionOwner } from "../persistence/ConnectionStore.ts"
import { Identifier } from "../persistence/Model.ts"

/** Stable provider-event identity, independent of who delivered it. */
export const ReceiptInput = Schema.Struct({
  ...P.AdmitInput.fields,
  machineId: P.MachineId,
  command: Schema.optionalKey(Schema.Literals(["stop", "reset"])),
})
export const Receive = Schema.Struct({
  ...ReceiptInput.fields,
  connector: Schema.Struct({
    ...ConnectionOwner.fields,
    connectionId: Identifier,
    actorId: Identifier,
  }),
}).check(Schema.makeFilter((input) => input.payload._tag === "Message"))
export type Receive = typeof Receive.Type

export const Receipt = Schema.TaggedUnion({
  Admitted: { request: P.WorkRequest },
  Steered: { control: P.Control },
  StopRequested: { sessionId: P.SessionId, control: Schema.NullOr(P.Control) },
  Reset: {
    session: P.Session,
    previousSessionId: P.SessionId,
    reset: P.ResetContext,
  },
  Imported: {
    sessionId: P.SessionId,
    sourceKey: Schema.NonEmptyString.check(Schema.isMaxLength(2048)),
    disposition: Schema.Literals([
      "Completed",
      "Steered",
      "PromptConsumed",
      "CommandConsumed",
      "Pending",
      "Cancelled",
    ]),
  },
})
export type Receipt = typeof Receipt.Type

export class Admission extends Context.Service<
  Admission,
  {
    readonly receive: (input: Receive) => Effect.Effect<Receipt, Failure>
  }
>()("chad/cloud/connections/Admission") {}
