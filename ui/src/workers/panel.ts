import { Component, Subscription } from "@effect/ui"
import { Clock, Layer, Schedule, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { retainedResult } from "../lifecycle/refresh.ts"
import { ReadOrigin, RefreshWorkers, RunWorkerOperation } from "./commands.ts"
import {
  Def,
  Message,
  Operation,
  pairWritable,
  registryWritable,
  type Model,
} from "./panel-state.ts"
import { ListWorkers } from "./queries.ts"
import { View } from "./panel-view.ts"

const decidePair = Def.update(($, message) => {
  const pair = $.model.pair
  if (!pairWritable($.model) || pair === null || $.props.active === false)
    return $.model
  if (message._tag === "Approved") {
    if (
      !$.model.identityConfirmed ||
      !$.model.capabilities.every((capability) =>
        pair.capabilities.includes(capability),
      )
    )
      return $.model
    return $.evolve({ busy: true, error: null }).run(
      RunWorkerOperation.make({
        operation: Operation.Approve({
          id: pair.id,
          expectedRevision: pair.revision,
          capabilities: $.model.capabilities,
          ...(pair.connector === undefined
            ? {}
            : { connector: pair.connector }),
        }),
      }),
    )
  }
  if (message._tag === "Denied")
    return $.evolve({ busy: true, error: null }).run(
      RunWorkerOperation.make({
        operation: Operation.Deny({
          id: pair.id,
          expectedRevision: pair.revision,
        }),
      }),
    )
  return $.model
})

/** Real cloud-owned worker registry and explicit owner pairing decisions. */
export const WorkersPanelNoDeps = Def.make({
  init: ($) => {
    const code = $.props.route?.search.pair.toUpperCase() ?? ""
    const model: Model = {
      retained: AsyncResult.initial(),
      after: null,
      history: [],
      now: 0,
      origin: "",
      pairing: code !== "",
      code,
      pair: null,
      capabilities: [],
      identityConfirmed: false,
      busy: false,
      pairBlocked: false,
      registryBlocked: false,
      revokeId: null,
      confirmation: "",
      error: null,
      notice: "",
    }
    return $.set(model).run(ReadOrigin.make({}))
  },
  update: {
    Ticked: ($, { now }) => $.evolve({ now }),
    ReceivedOrigin: ($, { origin }) => $.evolve({ origin }),
    ChangedRegistry: ($) => {
      const result = $.queries.registry
      const fresh = AsyncResult.isSuccess(result) && !result.waiting
      return $.evolve({
        retained: retainedResult(result, $.model.retained),
        registryBlocked: fresh ? false : $.model.registryBlocked,
      })
    },
    Refreshed: ($) =>
      $.model.busy || $.queries.registry.waiting
        ? $.model
        : $.run(RefreshWorkers.make({})),
    NextPage: ($) => {
      if (
        !registryWritable($.model, $.queries.registry) ||
        !AsyncResult.isSuccess($.queries.registry)
      )
        return $.model
      const next = $.queries.registry.value.page.next
      if (next === null) return $.model
      return $.evolve({
        after: next,
        history: [...$.model.history, $.model.after],
        retained: AsyncResult.initial(),
        revokeId: null,
        confirmation: "",
      })
    },
    PreviousPage: ($) => {
      if (
        !registryWritable($.model, $.queries.registry) ||
        $.model.history.length === 0
      )
        return $.model
      return $.evolve({
        after: $.model.history.at(-1) ?? null,
        history: $.model.history.slice(0, -1),
        retained: AsyncResult.initial(),
        revokeId: null,
        confirmation: "",
      })
    },
    OpenedPairing: ($) =>
      $.model.busy
        ? $.model
        : $.evolve({ pairing: true, notice: "", error: null }),
    ClosedPairing: ($) =>
      $.model.busy
        ? $.model
        : $.evolve({
            pairing: false,
            pair: null,
            capabilities: [],
            identityConfirmed: false,
            error: null,
          }),
    ChangedCode: ($, { value }) =>
      $.model.busy
        ? $.model
        : $.evolve({
            code: value.toUpperCase().trim(),
            pair: null,
            capabilities: [],
            identityConfirmed: false,
            error: null,
          }),
    Reviewed: ($) => {
      if ($.model.busy || $.props.active === false) return $.model
      if (!/^[0-9A-F]{8}$/.test($.model.code))
        return $.evolve({ error: "invalid" })
      return $.evolve({
        busy: true,
        pairBlocked: true,
        error: null,
        identityConfirmed: false,
        capabilities: [],
      }).run(
        RunWorkerOperation.make({
          operation: Operation.Review({ code: $.model.code }),
        }),
      )
    },
    ReceivedPair: ($, { pair }) =>
      $.evolve({
        pair,
        busy: false,
        pairBlocked: false,
        capabilities: [],
        identityConfirmed: false,
        error: null,
      }),
    ToggledCapability: ($, { capability }) => {
      if (
        !pairWritable($.model) ||
        !$.model.pair?.capabilities.includes(capability)
      )
        return $.model
      return $.evolve({
        capabilities: $.model.capabilities.includes(capability)
          ? $.model.capabilities.filter((value) => value !== capability)
          : [...$.model.capabilities, capability],
      })
    },
    ConfirmedIdentity: ($, { checked }) =>
      $.model.busy ? $.model : $.evolve({ identityConfirmed: checked }),
    Approved: decidePair,
    Denied: decidePair,
    ChangedDrain: ($, { machineId }) => {
      if (
        !registryWritable($.model, $.queries.registry) ||
        !AsyncResult.isSuccess($.queries.registry) ||
        $.props.active === false
      )
        return $.model
      const machine = $.queries.registry.value.page.machines.find(
        (machine) => machine.machineId === machineId,
      )
      if (machine === undefined || machine.revoked) return $.model
      return $.evolve({
        busy: true,
        error: null,
        notice: "",
        revokeId: null,
      }).run(
        RunWorkerOperation.make({
          operation: Operation.Drain({
            machineId,
            expectedRevision: machine.revision,
            draining: !machine.draining,
          }),
        }),
      )
    },
    RequestedRevoke: ($, { machineId }) =>
      registryWritable($.model, $.queries.registry)
        ? $.evolve({ revokeId: machineId, confirmation: "", error: null })
        : $.model,
    CancelledRevoke: ($) =>
      $.model.busy ? $.model : $.evolve({ revokeId: null, confirmation: "" }),
    ChangedConfirmation: ($, { value }) =>
      $.model.busy ? $.model : $.evolve({ confirmation: value }),
    ConfirmedRevoke: ($) => {
      if (
        !registryWritable($.model, $.queries.registry) ||
        !AsyncResult.isSuccess($.queries.registry) ||
        $.props.active === false
      )
        return $.model
      const machine = $.queries.registry.value.page.machines.find(
        (machine) => machine.machineId === $.model.revokeId,
      )
      if (
        machine === undefined ||
        machine.revoked ||
        $.model.confirmation !== machine.machineId
      )
        return $.model
      return $.evolve({ busy: true, error: null, notice: "" }).run(
        RunWorkerOperation.make({
          operation: Operation.Revoke({ machineId: machine.machineId }),
        }),
      )
    },
    SavedMachine: ($, { notice }) =>
      $.evolve({ busy: false, revokeId: null, confirmation: "", notice }),
    Failed: ($, { reason }) =>
      $.evolve({
        busy: false,
        error: reason,
        pairBlocked: true,
        registryBlocked: true,
      }),
  },
  subscriptions: ({ props }) =>
    props.active === false
      ? []
      : [
          Subscription.make(
            "workers-clock",
            Stream.fromEffectSchedule(
              Clock.currentTimeMillis,
              Schedule.spaced("5 seconds"),
            ).pipe(Stream.map((now) => Message.Ticked({ now }))),
          ),
        ],
  view: View,
})

/** Supplies feature dependencies without crossing the UI install boundary. */
export const WorkersPanel = WorkersPanelNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(ListWorkers.layer, RunWorkerOperation.layer),
  ),
)
