import { Layer } from "effect"
import { D1ExecutionStore } from "./D1Store.js"
import { executionD1Layer } from "./ExecutionD1.js"
import { machinesD1Layer } from "./MachinesD1.js"
import { sessionsD1Layer } from "./SessionsD1.js"

export const layerD1 = Layer.mergeAll(
  machinesD1Layer,
  sessionsD1Layer,
  executionD1Layer,
).pipe(Layer.provide(D1ExecutionStore.layer))
