import { Context, Effect, Layer, Redacted, Schema } from "effect"
import {
  AlreadyProcessingMessage,
  EntityNotAssignedToRunner,
  MailboxFull,
  PersistenceError,
} from "effect/cluster/ClusterError"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { Rpc, RpcClient, RpcGroup, RpcSerialization } from "effect/rpc"
import { ExecutionError, ExecutionStorageError } from "../execution/Errors.ts"
import * as P from "../execution/Protocol.ts"
import { Sessions } from "../execution/Services.ts"
import {
  Admit,
  ContinueSecret,
  Control,
  Receive,
  Reset,
} from "./SessionProtocol.ts"
import { SecretContinuation, SecretResult } from "../connections/Commands.ts"
import { PersistenceError as ConnectionPersistenceError } from "../persistence/Model.ts"
import {
  Cancel,
  Queue,
  Save,
  Seed,
  State,
  TimerError,
} from "./TimerProtocol.ts"
import { Admission, Receipt } from "../connections/Admission.ts"
import {
  ForwardCancel,
  ForwardSeed,
  ForwardQueue,
  ForwardSave,
  List,
  Page,
} from "./DirectoryProtocol.ts"

const routingErrors = [
  AlreadyProcessingMessage,
  EntityNotAssignedToRunner,
  MailboxFull,
  PersistenceError,
]
const timerFailure = Schema.Union([TimerError, ...routingErrors])
const sessionFailure = Schema.Union([
  ExecutionError,
  ExecutionStorageError,
  ...routingErrors,
])
const envelope = <S extends Schema.Top>(payload: S) =>
  Schema.Struct({
    entityId: Schema.String,
    payload,
    headers: Schema.Record(Schema.String, Schema.String),
  })
const Gateway = RpcGroup.make(
  Rpc.make("CloudTimerDirectory.seed", {
    payload: envelope(ForwardSeed),
    success: Schema.Int,
    error: timerFailure,
  }),
  Rpc.make("CloudTimerDirectory.save", {
    payload: envelope(ForwardSave),
    success: Schema.Int,
    error: timerFailure,
  }),
  Rpc.make("CloudTimerDirectory.cancel", {
    payload: envelope(ForwardCancel),
    success: Schema.Int,
    error: timerFailure,
  }),
  Rpc.make("CloudTimerDirectory.queue", {
    payload: envelope(ForwardQueue),
    error: timerFailure,
  }),
  Rpc.make("CloudTimerDirectory.list", {
    payload: envelope(List),
    success: Page,
    error: timerFailure,
  }),
  Rpc.make("CloudTimer.inspect", {
    payload: envelope(Schema.Void),
    success: State,
    error: timerFailure,
  }),
  Rpc.make("CloudTimer.inspectForMachine", {
    payload: envelope(Schema.Struct({ machineId: Schema.NonEmptyString })),
    success: State,
    error: timerFailure,
  }),
  Rpc.make("CloudSession.admit", {
    payload: envelope(Admit),
    success: P.WorkRequest,
    error: sessionFailure,
  }),
  Rpc.make("CloudSession.receive", {
    payload: envelope(Receive),
    success: Receipt,
    error: sessionFailure,
  }),
  Rpc.make("CloudSession.continueSecret", {
    payload: envelope(ContinueSecret),
    success: SecretResult,
    error: Schema.Union([sessionFailure, ConnectionPersistenceError]),
  }),
  Rpc.make("CloudSession.control", {
    payload: envelope(Control),
    success: P.Control,
    error: sessionFailure,
  }),
  Rpc.make("CloudSession.reset", {
    payload: envelope(Reset),
    success: P.Session,
    error: sessionFailure,
  }),
  Rpc.make("CloudSession.reassign", {
    payload: envelope(P.ReassignInput),
    success: P.Session,
    error: sessionFailure,
  }),
)
const clientEffect = RpcClient.make(Gateway)
type Client = Effect.Success<typeof clientEffect>

export const make = (
  binding: Pick<Fetcher, "fetch">,
  token: Redacted.Redacted<string>,
) => {
  const protocol = RpcClient.layerProtocolHttp({
    url: "https://cluster.internal/rpc",
    transformClient: HttpClient.mapRequest(
      HttpClientRequest.bearerToken(token),
    ),
  }).pipe(Layer.provide([FetchHttpClient.layer, RpcSerialization.layerNdjson]))
  const call = <A, E>(use: (client: Client) => Effect.Effect<A, E>) =>
    Effect.flatMap(clientEffect, use).pipe(
      Effect.scoped,
      Effect.provide(protocol),
      Effect.provideService(FetchHttpClient.Fetch, (input, init) =>
        binding.fetch(input, init),
      ),
    )
  return {
    list: (payload: List) =>
      call((client) =>
        client["CloudTimerDirectory.list"]({
          entityId: "workspace",
          payload,
          headers: {},
        }),
      ),
    timers: (entityId: string) => ({
      seed: (payload: Seed) =>
        call((client) =>
          client["CloudTimerDirectory.seed"]({
            entityId: "workspace",
            payload: new ForwardSeed({ timerId: entityId, command: payload }),
            headers: {},
          }),
        ),
      save: (payload: Save) =>
        call((client) =>
          client["CloudTimerDirectory.save"]({
            entityId: "workspace",
            payload: new ForwardSave({ timerId: entityId, command: payload }),
            headers: {},
          }),
        ),
      cancel: (payload: Cancel) =>
        call((client) =>
          client["CloudTimerDirectory.cancel"]({
            entityId: "workspace",
            payload: new ForwardCancel({ timerId: entityId, command: payload }),
            headers: {},
          }),
        ),
      queue: (payload: Queue) =>
        call((client) =>
          client["CloudTimerDirectory.queue"]({
            entityId: "workspace",
            payload: new ForwardQueue({ timerId: entityId, command: payload }),
            headers: {},
          }),
        ),
      inspect: () =>
        call((client) =>
          client["CloudTimer.inspect"]({
            entityId,
            payload: undefined,
            headers: {},
          }),
        ),
      inspectForMachine: (machineId: string) =>
        call((client) =>
          client["CloudTimer.inspectForMachine"]({
            entityId,
            payload: { machineId },
            headers: {},
          }),
        ),
    }),
    sessions: (entityId: string) => ({
      continueSecret: (payload: ContinueSecret) =>
        call((client) =>
          client["CloudSession.continueSecret"]({
            entityId,
            payload,
            headers: {},
          }),
        ),
      receive: (payload: Receive) =>
        call((client) =>
          client["CloudSession.receive"]({ entityId, payload, headers: {} }),
        ),
      admit: (payload: Admit) =>
        call((client) =>
          client["CloudSession.admit"]({ entityId, payload, headers: {} }),
        ),
      control: (payload: Control) =>
        call((client) =>
          client["CloudSession.control"]({ entityId, payload, headers: {} }),
        ),
      reset: (payload: Reset) =>
        call((client) =>
          client["CloudSession.reset"]({ entityId, payload, headers: {} }),
        ),
      reassign: (payload: P.ReassignInput) =>
        call((client) =>
          client["CloudSession.reassign"]({ entityId, payload, headers: {} }),
        ),
    }),
  }
}

export class PoolClients extends Context.Service<
  PoolClients,
  ReturnType<typeof make>
>()("chad/cloud/entities/PoolClients") {}

export const layer = (
  binding: Pick<Fetcher, "fetch">,
  token: Redacted.Redacted<string>,
) => Layer.succeed(PoolClients, make(binding, token))

const classify = (error: unknown) =>
  error instanceof ExecutionError || error instanceof ExecutionStorageError
    ? error
    : new ExecutionStorageError({ reason: "Unavailable" })

export const admissionThroughPool = Layer.effect(
  Admission,
  Effect.gen(function* () {
    const pool = yield* PoolClients
    return Admission.of({
      receive: (input) =>
        pool
          .sessions(input.sessionId)
          .receive(new Receive(input))
          .pipe(Effect.mapError(classify)),
    })
  }),
)

export const continuationsThroughPool = Layer.effect(
  SecretContinuation,
  Effect.gen(function* () {
    const pool = yield* PoolClients
    return SecretContinuation.of({
      admit: (input) =>
        pool
          .sessions(input.sessionId)
          .continueSecret(new ContinueSecret(input))
          .pipe(
            Effect.mapError((error) =>
              error instanceof ConnectionPersistenceError
                ? error
                : classify(error),
            ),
          ),
    })
  }),
)

export const sessionsThroughPool = Layer.effect(
  Sessions,
  Effect.gen(function* () {
    const local = yield* Sessions
    const pool = yield* PoolClients
    return Sessions.of({
      ...local,
      admit: (input) =>
        pool
          .sessions(input.sessionId)
          .admit(new Admit(input))
          .pipe(Effect.mapError(classify)),
      control: (input) =>
        pool
          .sessions(input.sessionId)
          .control(new Control(input))
          .pipe(Effect.mapError(classify)),
      reset: (input) =>
        pool
          .sessions(input.sessionId)
          .reset(new Reset(input))
          .pipe(Effect.mapError(classify)),
      reassign: (input) =>
        pool
          .sessions(input.sessionId)
          .reassign(input)
          .pipe(Effect.mapError(classify)),
    })
  }),
)
