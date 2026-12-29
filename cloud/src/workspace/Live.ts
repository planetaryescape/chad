import { Layer } from "effect"
import { Sync } from "../sync/Sync.ts"
import { Catalog } from "./Catalog.ts"
import { layer as storage } from "./D1WorkspaceStore.ts"
import { Notes } from "./Notes.ts"
import { Metadata } from "./Metadata.ts"
import { Todos } from "./Todos.ts"

export const layer = Layer.mergeAll(
  Todos.layer,
  Notes.layer,
  Catalog.layer,
  Metadata.layer,
  Sync.layer,
).pipe(Layer.provideMerge(storage))
