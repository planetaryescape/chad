import { Head, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { ActivityPanel } from "./activity/panel.ts"
import { Sidebar } from "./components/sidebar.ts"
import { HostPanel } from "./host/panel.ts"
import { Section, descriptions } from "./navigation.ts"
import { SentryPanel } from "./sentry/panel.ts"
import { TasksPanel } from "./tasks/panel.ts"
import { NotesPanel } from "./notes/panel.ts"
import { CatalogPanel } from "./catalog/panel.ts"

export const AppMessage = UiSchema.TaggedEnum({
  ClickedSection: { section: Section },
})

export const App = Html.component({
  name: "App",
  model: Schema.Struct({ section: Section }),
  message: AppMessage,
}).make({
  init: () => ({ section: "Tasks" }),
  update: {
    ClickedSection: ($, { section }) => $.evolve({ section }),
  },
  head: ({ model }) => [Head.title(`Chad | ${model.section}`)],
  view: (h, model) =>
    h.div.class("app-shell").children(
      Sidebar(h, {
        selected: model.section,
        onSelect: (section) => AppMessage.ClickedSection({ section }),
      }),
      h.main
        .attr("id", "workspace")
        .class("workspace")
        .children(
          h.header
            .class("topbar")
            .children(
              h.h1.children(model.section),
              h.p.class("muted").children(descriptions[model.section]),
            ),
          h.keepAlive((s) => {
            switch (model.section) {
              case "Tasks":
                return TasksPanel(s, {})
              case "Notes":
                return NotesPanel(s, {})
              case "Catalog":
                return CatalogPanel(s, {})
              case "Activity":
                return ActivityPanel(s, {})
              case "Host":
                return HostPanel(s, {})
              case "Sentry":
                return SentryPanel(s, {})
            }
          }),
        ),
    ),
})
