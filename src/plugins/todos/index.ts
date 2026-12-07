import { Layer } from "effect"
import * as Plugin from "../../Plugin.ts"
import { server } from "./Http.ts"
import { Todos } from "./Todos.ts"
import { handlers, tools } from "./Tools.ts"
import { Notes } from "./Notes.ts"
import * as NoteTools from "./NoteTools.ts"
import { Catalog } from "./Catalog.ts"
import * as CatalogTools from "./CatalogTools.ts"

export { Todos, Todos as Service } from "./Todos.ts"
export { handlers, handlerLayer, tools, toolkit } from "./Tools.ts"

export default Plugin.make(
  Layer.mergeAll(
    Plugin.toolkit(tools).pipe(Layer.provide(handlers)),
    Plugin.toolkit(NoteTools.tools).pipe(Layer.provide(NoteTools.handlers)),
    Plugin.toolkit(CatalogTools.tools).pipe(
      Layer.provide(CatalogTools.handlers),
    ),
    Plugin.background(server),
  ).pipe(Layer.provide([Todos.layer, Notes.layer, Catalog.layer])),
)
