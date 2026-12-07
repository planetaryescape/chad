import { BrowserHost } from "@effect/ui/html"
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { App } from "./app.ts"
import "./styles/shell.css"
import "./styles/projections.css"
import "./tasks/board.css"
import "./notes/notes.css"
import "./catalog/catalog.css"

const root = document.getElementById("root")

if (root !== null) {
  BrowserHost.mount(App, {}, root).pipe(
    Layer.provide(
      Layer.mergeAll(
        FetchHttpClient.layer,
        Layer.succeed(FetchHttpClient.RequestInit, {
          credentials: "same-origin",
          cache: "no-store",
          redirect: "error",
        }),
      ),
    ),
    Layer.launch,
    Effect.runFork,
  )
}
