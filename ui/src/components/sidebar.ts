import type { Html } from "@effect/ui/html"
import portrait from "../brand/chad.svg?inline"
import { sections, type Section } from "../navigation.ts"
import { AppRoute, routeSection, sectionRoute } from "../routes.ts"

export const Sidebar = <M>(
  h: Html.H<M>,
  options: {
    readonly selected: Section
    readonly destinations: ReadonlyArray<AppRoute>
  },
) =>
  h.aside.class("sidebar").children(
    h.a
      .class("skip-link")
      .attr("href", "#workspace")
      .children("Skip to workspace"),
    h.div
      .class("brand")
      .children(
        h.div
          .class("brand-portrait")
          .children(h.img.attr("src", portrait).attr("alt", "")),
        h.div.class("brand-name").children("chad"),
      ),
    h.nav.attr("aria-label", "Dashboard sections").children(
      sections.map((section) =>
        h.a
          .key(section)
          .attr(
            "href",
            AppRoute.print(
              options.destinations.find(
                (route) => routeSection(route) === section,
              ) ?? sectionRoute(section),
            ),
          )
          .class(options.selected === section ? "selected" : "")
          .attr("aria-current", options.selected === section ? "page" : "false")
          .children(section),
      ),
    ),
    h.button
      .attr("type", "button")
      .class("command-trigger")
      .children("Commands", h.kbd.children("⌘K")),
  )
