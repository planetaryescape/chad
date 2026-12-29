import { Component, Head, Router, Subscription, UiSchema } from "@effect/ui"
import { Html, HtmlSubscription } from "@effect/ui/html"
import { Schema, Stream } from "effect"
import { browserVisibility } from "./lifecycle/browser-activity.ts"
import { ActivityPanel } from "./activity/panel.ts"
import { Sidebar } from "./components/sidebar.ts"
import { HostPanel } from "./host/panel.ts"
import { MemoryPanel } from "./memory/panel.ts"
import { Section } from "./navigation.ts"
import { SentryPanel } from "./sentry/panel.ts"
import { TasksPanel } from "./tasks/panel.ts"
import { NotesPanel } from "./notes/panel.ts"
import { commandBar } from "./command-bar.ts"
import { AppRoute, routeSection } from "./routes.ts"
import { WorkersPanel } from "./workers/panel.ts"

const PullRequestsPanel = Component.lazy("PullRequestsPanel", () =>
  import("./pull-requests/panel.ts").then((module) => module.PullRequestsPanel),
)

export const AppMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute },
  ChangedVisibility: { visible: Schema.Boolean, focused: Schema.Boolean },
  FocusedWindow: {},
  BlurredWindow: {},
})

export const App = Html.component({
  name: "App",
  props: Schema.Struct({ route: Schema.optionalKey(AppRoute) }),
  model: Schema.Struct({
    route: AppRoute,
    section: Section,
    visited: Schema.Array(AppRoute),
    visible: Schema.Boolean,
    focused: Schema.Boolean,
    ready: Schema.Boolean,
  }),
  message: AppMessage,
}).make({
  init: ($) => ({
    route: $.props.route ?? AppRoute.Tasks(),
    section: routeSection($.props.route ?? AppRoute.Tasks()),
    visited: [$.props.route ?? AppRoute.Tasks()],
    visible: false,
    focused: false,
    ready: false,
  }),
  update: {
    ChangedRoute: ($, { route }) => {
      const section = routeSection(route)
      return $.evolve({
        route,
        section,
        visited: $.model.visited.some(
          (visited) => routeSection(visited) === section,
        )
          ? $.model.visited.map((visited) =>
              routeSection(visited) === section ? route : visited,
            )
          : [...$.model.visited, route],
      })
    },
    ChangedVisibility: ($, { visible, focused }) =>
      $.evolve({
        visible,
        focused: $.model.ready ? $.model.focused : focused,
        ready: true,
      }),
    FocusedWindow: ($) => $.evolve({ focused: true }),
    BlurredWindow: ($) => $.evolve({ focused: false }),
  },
  subscriptions: ({ model }) => [
    Router.subscription(AppRoute, model.route, (route) =>
      AppMessage.ChangedRoute({ route }),
    ),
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
        destinations: model.visited,
      }),
      h.main
        .attr("id", "workspace")
        .class("workspace")
        .children(
          h.header.class("topbar").children(h.h1.children(model.section)),
          model.visited.map((lastRoute) => {
            const section = routeSection(lastRoute)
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
                  return TasksPanel(h, {
                    props: {
                      ...props,
                      route:
                        lastRoute._tag === "Tasks"
                          ? lastRoute
                          : AppRoute.Tasks(),
                    },
                  })
                case "Notes":
                  return NotesPanel(h, {
                    props: {
                      ...props,
                      route:
                        lastRoute._tag === "Notes"
                          ? lastRoute
                          : AppRoute.Notes(),
                    },
                  })
                case "Memory":
                  return MemoryPanel(h, {
                    props: {
                      ...props,
                      route:
                        lastRoute._tag === "Memory"
                          ? lastRoute
                          : AppRoute.Memory(),
                    },
                  })
                case "Activity":
                  return ActivityPanel(h, { props })
                case "Workers":
                  return WorkersPanel(h, {
                    key:
                      lastRoute._tag === "Workers" ? lastRoute.search.pair : "",
                    props: {
                      ...props,
                      route:
                        lastRoute._tag === "Workers"
                          ? lastRoute
                          : AppRoute.Workers(),
                    },
                  })
                case "Host":
                  return HostPanel(h, { props })
                case "Sentry":
                  return SentryPanel(h, { props })
                case "Pull requests":
                  return PullRequestsPanel(h, {
                    props: {
                      ...props,
                      route:
                        lastRoute._tag === "PullRequest" ||
                        lastRoute._tag === "PullRequests"
                          ? lastRoute
                          : AppRoute.PullRequests(),
                    },
                    fallback: (result) =>
                      h.p
                        .attr("role", "status")
                        .children(
                          result._tag === "Failure"
                            ? "Could not load pull requests. Reload the page to retry."
                            : "Loading pull requests…",
                        ),
                  })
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
