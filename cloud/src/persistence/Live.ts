import { Layer } from "effect"
import { layer as connections } from "./ConnectionStore.ts"
import { layer as archives } from "./ImportArchive.ts"
import { layer as plugins } from "./PluginStore.ts"
import { layer as notices } from "./Notices.ts"
import { layer as chat } from "./ChatOperations.ts"
import { ChatMediaStorage } from "./ChatMediaStorage.ts"

export const withChatMedia = (media: Layer.Layer<ChatMediaStorage>) =>
  Layer.mergeAll(
    plugins,
    connections,
    archives,
    chat.pipe(Layer.provide(media)),
    notices.pipe(Layer.provide(connections)),
  )
export const layer = withChatMedia(ChatMediaStorage.unavailable)
