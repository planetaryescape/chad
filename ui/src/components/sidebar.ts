import type { Html } from "@effect/ui/html"
import portrait from "../brand/chad.svg?inline"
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
        h.button
          .key(section)
          .attr("type", "button")
          .class(options.selected === section ? "selected" : "")
          .attr("aria-current", options.selected === section ? "page" : "false")
          .on("click", options.onSelect(section))
          .children(section),
      ),
    ),
    h.button
      .attr("type", "button")
      .class("command-trigger")
      .children("Commands", h.kbd.children("⌘K")),
  )
