import { Layer } from "effect"
import { layer as connections } from "./ConnectionStore.ts"
import { layer as archives } from "./ImportArchive.ts"
import { layer as plugins } from "./PluginStore.ts"
import { layer as notices } from "./Notices.ts"
import { layer as chat } from "./ChatOperations.ts"

const stores = Layer.mergeAll(plugins, connections, archives, chat)
export const layer = Layer.mergeAll(
  stores,
  notices.pipe(Layer.provide(connections)),
)
