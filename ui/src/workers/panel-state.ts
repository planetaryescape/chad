import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { WorkersRoute } from "../routes.ts"
import { ConnectorScope, PairDetail, WorkersError } from "./domain.ts"
import { ListWorkers, RegistrySnapshot } from "./queries.ts"

/** Operations carry the revisions and permissions the owner actually reviewed. */
export const Operation = UiSchema.TaggedEnum({
  Review: { code: Schema.String },
  Approve: {
    id: Schema.String,
    expectedRevision: Schema.Natural,
    capabilities: Schema.Array(Schema.String),
    connector: Schema.optionalKey(ConnectorScope),
  },
  Deny: { id: Schema.String, expectedRevision: Schema.Natural },
  Drain: {
    machineId: Schema.String,
    expectedRevision: Schema.Natural,
    draining: Schema.Boolean,
  },
  Revoke: { machineId: Schema.String },
})

/** Workers screen messages. */
export const Message = UiSchema.TaggedEnum({
  ChangedRegistry: {},
  Refreshed: {},
  NextPage: {},
  PreviousPage: {},
  OpenedPairing: {},
  ClosedPairing: {},
  ChangedCode: { value: Schema.String },
  Reviewed: {},
  ToggledCapability: { capability: Schema.String },
  ConfirmedIdentity: { checked: Schema.Boolean },
  Approved: {},
  Denied: {},
  ReceivedPair: { pair: PairDetail },
  ChangedDrain: { machineId: Schema.String },
  RequestedRevoke: { machineId: Schema.String },
  CancelledRevoke: {},
  ChangedConfirmation: { value: Schema.String },
  ConfirmedRevoke: {},
  SavedMachine: { notice: Schema.String },
  Failed: { reason: WorkersError.fields.reason },
  Ticked: { now: Schema.Number },
  ReceivedOrigin: { origin: Schema.String },
})

/** UI state retains observations, never credentials. */
export const Model = Schema.Struct({
  retained: AsyncResult.Schema({
    success: RegistrySnapshot,
    error: WorkersError,
  }),
  after: Schema.NullOr(Schema.String),
  history: Schema.Array(Schema.NullOr(Schema.String)),
  now: Schema.Number,
  origin: Schema.String,
  pairing: Schema.Boolean,
  code: Schema.String,
  pair: Schema.NullOr(PairDetail),
  capabilities: Schema.Array(Schema.String),
  identityConfirmed: Schema.Boolean,
  busy: Schema.Boolean,
  pairBlocked: Schema.Boolean,
  registryBlocked: Schema.Boolean,
  revokeId: Schema.NullOr(Schema.String),
  confirmation: Schema.String,
  error: Schema.NullOr(WorkersError.fields.reason),
  notice: Schema.String,
})
export type Model = typeof Model.Type

/** A retained or aging registry must not authorize a write. */
export const registryWritable = (
  model: Model,
  result: AsyncResult.AsyncResult<typeof RegistrySnapshot.Type, WorkersError>,
) =>
  !model.busy &&
  !model.registryBlocked &&
  !result.waiting &&
  AsyncResult.isSuccess(result) &&
  model.now - result.value.readAt <= 90_000

/** A pending request can only be decided before its server-provided deadline. */
export const pairWritable = (model: Model) =>
  !model.busy &&
  !model.pairBlocked &&
  model.pair !== null &&
  model.pair.state === "Pending" &&
  model.now < model.pair.expiresAt

/** Shared component definition for the pure update and view. */
export const Def = Html.component({
  name: "WorkersPanel",
  props: Schema.Struct({
    active: Schema.optionalKey(Schema.Boolean),
    route: Schema.optionalKey(WorkersRoute),
  }),
  model: Model,
  message: Message,
  restore: false,
  queries: {
    registry: {
      query: ListWorkers,
      args: ({ props, model }) =>
        props.active !== false ? { after: model.after } : undefined,
      onChange: () => Message.ChangedRegistry(),
    },
  },
})
