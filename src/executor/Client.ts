import { Context, Effect, Layer, Schema } from "effect"
import type { Config } from "./Config.ts"
import { CloudState } from "./CloudState.ts"
import * as P from "./Protocol.ts"
import * as W from "./Wire.ts"
import * as Transport from "./WireClient.ts"

const decodeOutcome = Effect.fnUntraced(function* (outcome: W.Outcome) {
  if (outcome._tag === "Failed") {
    return { _tag: "Failed", reason: outcome.reason } satisfies P.Outcome
  }
  if (outcome._tag === "Stopped") {
    return { _tag: "Stopped" } satisfies P.Outcome
  }
  const result = yield* Schema.decodeUnknownEffect(
    Schema.Struct({ summary: Schema.String }),
  )(outcome.result).pipe(
    Effect.mapError(
      () =>
        new P.CloudError({ operation: "outcome", reason: "InvalidResponse" }),
    ),
  )
  return { _tag: "Answered", summary: result.summary } satisfies P.Outcome
})

const encodeOutcome = (outcome: P.Outcome): W.Outcome => {
  if (outcome._tag === "Answered") {
    return { _tag: "Succeeded", result: { summary: outcome.summary } }
  }
  if (outcome._tag === "Failed") return outcome
  return { _tag: "Stopped", reason: "Stopped by the owner" }
}

export class Client extends Context.Service<
  Client,
  {
    readonly connect: (
      input: P.Connect,
    ) => Effect.Effect<typeof P.Connected.Type, P.CloudError>
    readonly heartbeat: (
      input: P.Connect,
    ) => Effect.Effect<typeof P.Connected.Type, P.CloudError>
    readonly reconcile: (
      input: P.Reconcile,
    ) => Effect.Effect<P.Reconciled, P.CloudError>
    readonly work: (
      machine: P.MachineIdentity,
      after: string | null,
    ) => Effect.Effect<P.Work, P.CloudError>
    readonly claim: (input: P.Claim) => Effect.Effect<P.Claimed, P.CloudError>
    readonly checkpoint: (
      input: P.Checkpoint,
    ) => Effect.Effect<typeof P.Checkpointed.Type, P.CloudError>
    readonly complete: (
      input: P.Complete,
    ) => Effect.Effect<typeof P.Completed.Type, P.CloudError>
    readonly controls: Transport.WireClient["Service"]["controls"]
    readonly acknowledge: Transport.WireClient["Service"]["acknowledge"]
    readonly interrupt: Transport.WireClient["Service"]["interrupt"]
    readonly reportCapabilities: Transport.WireClient["Service"]["reportCapabilities"]
  }
>()("chad/executor/Client") {}

export const adapter = Layer.effect(
  Client,
  Effect.gen(function* () {
    const transport = yield* Transport.WireClient
    const state = yield* CloudState
    return Client.of({
      connect: (input) =>
        transport.connect({
          ...input.machine,
          protocolVersion: input.protocolVersion,
        }),
      heartbeat: Effect.fnUntraced(function* (input: P.Connect) {
        const machine = yield* transport.heartbeat(input.machine)
        if (machine.incarnationId === null || machine.revoked) {
          return yield* new P.CloudError({
            operation: "heartbeat",
            reason: "WrongExecution",
          })
        }
        return {
          protocolVersion: 1,
          machine: {
            machineId: machine.machineId,
            incarnationId: machine.incarnationId,
          },
        } satisfies typeof P.Connected.Type
      }),
      reconcile: state.reconcile,
      work: (machine, after) =>
        transport.work({
          incarnationId: machine.incarnationId,
          after,
          limit: 20,
        }),
      claim: Effect.fnUntraced(function* (input: P.Claim) {
        const claimed = yield* transport.claim({
          requestKey: input.requestKey,
          incarnationId: input.machine.incarnationId,
          operationId: input.operationId,
        })
        if (claimed._tag === "AlreadyFinished") {
          return {
            _tag: "AlreadyFinished",
            outcome: yield* decodeOutcome(claimed.outcome),
          } satisfies P.Claimed
        }
        return {
          _tag: "Granted",
          execution: claimed.execution,
          snapshot: yield* state.restore(claimed.execution, claimed.request),
        } satisfies P.Claimed
      }),
      checkpoint: (input) =>
        transport.checkpoint({
          execution: input.execution,
          operationId: input.operationId,
          firstSequence: input.firstSequence,
          events: input.events.map((event): typeof W.Event.Type => {
            if (event._tag === "Usage") return { _tag: "Usage", ...event.usage }
            if (
              event._tag === "System" ||
              event._tag === "TurnMetadata" ||
              event._tag === "NativeState"
            )
              return { _tag: "Context", update: event }
            return { _tag: "History", message: event }
          }),
        }),
      complete: Effect.fnUntraced(function* (input: P.Complete) {
        const result = yield* transport.complete({
          execution: input.execution,
          operationId: input.operationId,
          outcome: encodeOutcome(input.outcome),
          checkpoint: {
            firstSequence: input.committedThrough + 1,
            events: [],
          },
        })
        if (result.committedThrough !== input.committedThrough) {
          return yield* new P.CloudError({
            operation: "complete",
            reason: "InvalidResponse",
          })
        }
        return { outcome: yield* decodeOutcome(result.outcome) }
      }),
      controls: transport.controls,
      acknowledge: transport.acknowledge,
      interrupt: transport.interrupt,
      reportCapabilities: transport.reportCapabilities,
    })
  }),
)

export const layer = (config: Config) =>
  adapter.pipe(Layer.provide(Transport.layer(config)))
