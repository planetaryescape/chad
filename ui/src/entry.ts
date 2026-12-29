import { Router } from "@effect/ui"
import { BrowserHost, BrowserRouter } from "@effect/ui/html"
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { App } from "./app.ts"
import { AppRoute } from "./routes.ts"
import "./styles/shell.css"
import "./styles/projections.css"
import "./tasks/board.css"
import "./notes/notes.css"
import "./memory/memory.css"
import "./workers/workers.css"

const root = document.getElementById("root")

if (root !== null) {
  BrowserHost.mount(App, Router.props(AppRoute), root).pipe(
    Layer.provide(
      Layer.mergeAll(
        FetchHttpClient.layer,
        BrowserRouter.layer({ routes: AppRoute }),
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
