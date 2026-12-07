import { Head, Subscription, UiSchema } from "@effect/ui"
import { Html, HtmlSubscription } from "@effect/ui/html"
import { Schema, Stream } from "effect"
import { browserVisibility } from "./lifecycle/browser-activity.ts"
import { ActivityPanel } from "./activity/panel.ts"
import { Sidebar } from "./components/sidebar.ts"
import { HostPanel } from "./host/panel.ts"
import { Section } from "./navigation.ts"
import { SentryPanel } from "./sentry/panel.ts"
import { TasksPanel } from "./tasks/panel.ts"
import { NotesPanel } from "./notes/panel.ts"
import { CatalogPanel } from "./catalog/panel.ts"
import { commandBar } from "./command-bar.ts"

export const AppMessage = UiSchema.TaggedEnum({
  ClickedSection: { section: Section },
  ChangedVisibility: { visible: Schema.Boolean, focused: Schema.Boolean },
  FocusedWindow: {},
  BlurredWindow: {},
})

export const App = Html.component({
  name: "App",
  model: Schema.Struct({
    section: Section,
    visited: Schema.Array(Section),
    visible: Schema.Boolean,
    focused: Schema.Boolean,
    ready: Schema.Boolean,
  }),
  message: AppMessage,
}).make({
  init: () => ({
    section: "Tasks",
    visited: ["Tasks"],
    visible: false,
    focused: false,
    ready: false,
  }),
  update: {
    ClickedSection: ($, { section }) =>
      $.evolve({
        section,
        visited: $.model.visited.includes(section)
          ? $.model.visited
          : [...$.model.visited, section],
      }),
    ChangedVisibility: ($, { visible, focused }) =>
      $.evolve({
        visible,
        focused: $.model.ready ? $.model.focused : focused,
        ready: true,
      }),
    FocusedWindow: ($) => $.evolve({ focused: true }),
    BlurredWindow: ($) => $.evolve({ focused: false }),
  },
  subscriptions: () => [
    Subscription.make("command-bar", commandBar),
    Subscription.make(
      "browser-visibility",
      browserVisibility.pipe(Stream.map(AppMessage.ChangedVisibility)),
    ),
    HtmlSubscription.onWindow("focus", () => AppMessage.FocusedWindow()),
    HtmlSubscription.onWindow("blur", () => AppMessage.BlurredWindow()),
  ],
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
          h.header.class("topbar").children(h.h1.children(model.section)),
          model.visited.map((section) => {
            const props = {
              active:
                model.ready &&
                model.visible &&
                model.focused &&
                model.section === section,
            }
            const panel = () => {
              switch (section) {
                case "Tasks":
                  return TasksPanel(h, { props })
                case "Notes":
                  return NotesPanel(h, { props })
                case "Catalog":
                  return CatalogPanel(h, { props })
                case "Activity":
                  return ActivityPanel(h, { props })
                case "Host":
                  return HostPanel(h, { props })
                case "Sentry":
                  return SentryPanel(h, { props })
              }
            }
            return h.div
              .key(section)
              .attr("hidden", section !== model.section ? "" : undefined)
              .children(panel())
          }),
        ),
    ),
})
