import { Schema } from "effect"
import { Entity } from "effect/cluster"
import { Rpc } from "effect/rpc"
import { Observation } from "../../src/entities/TimerDispatch.ts"
import { Run } from "../../src/entities/TimerProtocol.ts"

export const DispatchState = Schema.Struct({
  runs: Schema.Array(Run),
  finished: Schema.Record(Schema.String, Schema.Int),
  ready: Schema.Boolean,
})

export const Dispatch = Entity.make("EntitiesDispatch", [
  Rpc.make("reconcile", { payload: Run, success: Observation }),
  Rpc.make("ready", { success: Schema.Boolean }),
  Rpc.make("finish", {
    payload: { key: Schema.String, completedAt: Schema.Int },
  }),
  Rpc.make("setReady", { payload: { value: Schema.Boolean } }),
  Rpc.make("inspect", { success: DispatchState }),
])
