import { PrimaryKey, Schema } from "effect"
import { ClusterSchema, Entity } from "effect/cluster"
import { Rpc } from "effect/rpc"
import { ExecutionError, ExecutionStorageError } from "../execution/Errors.ts"
import * as P from "../execution/Protocol.ts"
import { fingerprint } from "./CommandIdentity.ts"
import { Receive as ReceivePayload, Receipt } from "../connections/Admission.ts"
import { GuardedSecret, SecretResult } from "../connections/Commands.ts"
import { PersistenceError as ConnectionPersistenceError } from "../persistence/Model.ts"

export class ContinueSecret extends Schema.Class<ContinueSecret>(
  "cloud/Session/ContinueSecret",
)(GuardedSecret.fields) {
  [PrimaryKey.symbol]() {
    return fingerprint(this)
  }
}

export class Receive extends Schema.Class<Receive>("cloud/Session/Receive")(
  ReceivePayload.fields,
) {
  [PrimaryKey.symbol]() {
    return fingerprint(this)
  }
}

export class Admit extends Schema.Class<Admit>("cloud/Session/Admit")(
  P.AdmitInput.fields,
) {
  [PrimaryKey.symbol]() {
    return fingerprint({
      sessionId: this.sessionId,
      requestKey: this.requestKey,
      turnId: this.turnId,
      payload: this.payload,
      ...(this.prompt === undefined ? {} : { prompt: this.prompt }),
      ...(this.expectedMachineId === undefined
        ? {}
        : { expectedMachineId: this.expectedMachineId }),
    })
  }
}

export class Control extends Schema.Class<Control>("cloud/Session/Control")(
  P.ControlInput.fields,
) {
  [PrimaryKey.symbol]() {
    return fingerprint(this)
  }
}

export class Reset extends Schema.Class<Reset>("cloud/Session/Reset")(
  P.ResetInput.fields,
) {
  [PrimaryKey.symbol]() {
    return fingerprint(this)
  }
}

const Failure = Schema.Union([ExecutionError, ExecutionStorageError])

export const Session = Entity.make("CloudSession", [
  Rpc.make("continueSecret", {
    payload: ContinueSecret,
    success: SecretResult,
    error: Schema.Union([Failure, ConnectionPersistenceError]),
  }).annotate(ClusterSchema.Persisted, true),
  Rpc.make("receive", {
    payload: Receive,
    success: Receipt,
    error: Failure,
  }).annotate(ClusterSchema.Persisted, true),
  Rpc.make("admit", {
    payload: Admit,
    success: P.WorkRequest,
    error: Failure,
  }).annotate(ClusterSchema.Persisted, true),
  Rpc.make("control", {
    payload: Control,
    success: P.Control,
    error: Failure,
  }).annotate(ClusterSchema.Persisted, true),
  Rpc.make("reset", {
    payload: Reset,
    success: P.Session,
    error: Failure,
  }).annotate(ClusterSchema.Persisted, true),
  Rpc.make("reassign", {
    payload: P.ReassignInput,
    success: P.Session,
    error: Failure,
  }),
])
