import { Layer } from "effect"
import * as Plugin from "../../Plugin.ts"
import { server } from "./Http.ts"
import { Todos } from "./Todos.ts"
import { handlers, tools } from "./Tools.ts"

export { Todos, Todos as Service } from "./Todos.ts"
export { handlers, handlerLayer, tools, toolkit } from "./Tools.ts"

export default Plugin.make(
  Layer.mergeAll(
    Plugin.toolkit(tools).pipe(Layer.provide(handlers)),
    Plugin.background(server),
  ).pipe(Layer.provide(Todos.layer)),
)
