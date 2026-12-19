import { Layer } from "effect"
import { Catalog } from "./Catalog.ts"
import { layer as storage } from "./D1WorkspaceStore.ts"
import { Notes } from "./Notes.ts"
import { Todos } from "./Todos.ts"

export const layer = Layer.mergeAll(
  Todos.layer,
  Notes.layer,
  Catalog.layer,
).pipe(Layer.provideMerge(storage))
