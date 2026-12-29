import { Context, Effect, Redacted } from "effect"
import type { Failure } from "./Errors.js"
import type * as P from "./Protocol.js"

export class ExecutionRuntime extends Context.Service<
  ExecutionRuntime,
  {
    readonly now: Effect.Effect<number>
    readonly nextAttemptId: Effect.Effect<P.AttemptId>
  }
>()("chad/cloud/execution/ExecutionRuntime") {}

export class Machines extends Context.Service<
  Machines,
  {
    readonly reportCapabilities: (
      principal: P.MachineId,
      input: P.ReportCapabilitiesInput,
    ) => Effect.Effect<P.Machine, Failure>
    readonly credentialVerifier: (machineId: P.MachineId) => Effect.Effect<
      {
        readonly credentialHash: Redacted.Redacted<string>
        readonly revoked: boolean
      },
      Failure
    >
    readonly register: (
      input: P.RegisterMachineInput,
    ) => Effect.Effect<P.Machine, Failure>
    readonly connect: (
      principal: P.MachineId,
      input: P.ConnectInput,
    ) => Effect.Effect<typeof P.ConnectResult.Type, Failure>
    readonly heartbeat: (
      principal: P.MachineId,
      identity: P.MachineIdentity,
    ) => Effect.Effect<P.Machine, Failure>
    readonly contactLost: (
      identity: P.MachineIdentity,
    ) => Effect.Effect<P.Machine, Failure>
    readonly setDraining: (
      input: P.SetDrainingInput,
    ) => Effect.Effect<P.Machine, Failure>
    readonly revoke: (machineId: P.MachineId) => Effect.Effect<void, Failure>
    readonly list: (input: {
      readonly after: P.MachineId | null
      readonly limit: number
    }) => Effect.Effect<
      {
        readonly machines: ReadonlyArray<P.Machine>
        readonly next: P.MachineId | null
      },
      Failure
    >
  }
>()("chad/cloud/execution/Machines") {}

export class Sessions extends Context.Service<
  Sessions,
  {
    readonly active: (
      sessionId: P.SessionId,
      expectedMachineId?: P.MachineId,
    ) => Effect.Effect<P.Attempt | null, Failure>
    readonly resolveStopped: (
      input: P.ResolveStoppedInput,
    ) => Effect.Effect<P.Attempt, Failure>
    readonly create: (
      input: P.CreateSessionInput,
    ) => Effect.Effect<P.Session, Failure>
    readonly get: (
      sessionId: P.SessionId,
      expectedMachineId?: P.MachineId,
    ) => Effect.Effect<P.Session, Failure>
    readonly admit: (
      input: P.AdmitInput,
    ) => Effect.Effect<P.WorkRequest, Failure>
    readonly reassign: (
      input: P.ReassignInput,
    ) => Effect.Effect<P.Session, Failure>
    readonly control: (
      input: P.ControlInput,
    ) => Effect.Effect<P.Control, Failure>
    readonly cancelPending: (
      requestKey: P.RequestKey,
      expectedMachineId?: P.MachineId,
    ) => Effect.Effect<void, Failure>
    readonly requestMachine: (
      requestKey: P.RequestKey,
    ) => Effect.Effect<P.MachineId, Failure>
    readonly reset: (input: P.ResetInput) => Effect.Effect<P.Session, Failure>
  }
>()("chad/cloud/execution/Sessions") {}

export class Execution extends Context.Service<
  Execution,
  {
    readonly listAttempts: (
      principal: P.MachineId,
      input: P.ListAttemptsInput,
    ) => Effect.Effect<P.ListAttemptsResult, Failure>
    readonly snapshot: (
      principal: P.MachineId,
      execution: P.ExecutionRef,
      page?: P.SnapshotInput,
    ) => Effect.Effect<P.Snapshot, Failure>
    readonly listWork: (
      principal: P.MachineId,
      input: P.ListWorkInput,
    ) => Effect.Effect<P.ListWorkResult, Failure>
    readonly claim: (
      principal: P.MachineId,
      input: P.ClaimInput,
    ) => Effect.Effect<P.ClaimResult, Failure>
    readonly checkpoint: (
      principal: P.MachineId,
      input: P.CheckpointInput,
    ) => Effect.Effect<P.CheckpointResult, Failure>
    readonly complete: (
      principal: P.MachineId,
      input: P.CompleteInput,
    ) => Effect.Effect<P.CompleteResult, Failure>
    readonly interrupt: (
      principal: P.MachineId,
      input: P.InterruptInput,
    ) => Effect.Effect<P.Attempt, Failure>
    readonly reconcile: (
      principal: P.MachineId,
      input: P.ReconcileInput,
    ) => Effect.Effect<P.ReconcileResult, Failure>
    readonly getAttempt: (
      principal: P.MachineId,
      execution: P.ExecutionRef,
    ) => Effect.Effect<P.Attempt, Failure>
    readonly listControls: (
      principal: P.MachineId,
      input: P.ListControlsInput,
    ) => Effect.Effect<P.ListControlsResult, Failure>
    readonly acknowledgeControl: (
      principal: P.MachineId,
      input: P.AcknowledgeControlInput,
    ) => Effect.Effect<void, Failure>
    readonly events: (
      principal: P.MachineId,
      input: {
        readonly execution: P.ExecutionRef
        readonly afterSequence: number
        readonly limit: number
      },
    ) => Effect.Effect<
      ReadonlyArray<{
        readonly sequence: number
        readonly event: P.ExecutionEvent
      }>,
      Failure
    >
  }
>()("chad/cloud/execution/Execution") {}
