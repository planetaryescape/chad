import type { Html } from "@effect/ui/html"
import { sections, type Section } from "../navigation.ts"

export const Sidebar = <M>(
  h: Html.H<M>,
  options: {
    readonly selected: Section
    readonly onSelect: (section: Section) => M
  },
) =>
  h.aside.class("sidebar").children(
    h.a
      .class("skip-link")
      .attr("href", "#workspace")
      .children("Skip to workspace"),
    h.div.class("brand").children("Chad"),
    h.nav.attr("aria-label", "Dashboard sections").children(
      sections.map((section) =>
        h.button
          .key(section)
          .attr("type", "button")
          .class(options.selected === section ? "selected" : "")
          .attr("aria-current", options.selected === section ? "page" : "false")
          .on("click", options.onSelect(section))
          .children(section),
      ),
    ),
    h.p
      .class("sidebar-footer")
      .children("Private workspace. Task status changes never start work."),
  )
