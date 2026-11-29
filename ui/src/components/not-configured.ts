import type { Html } from "@effect/ui/html"
import type { Section } from "../navigation.ts"

export const NotConfigured = <M>(h: Html.H<M>, section: Section) =>
  h.section
    .class("not-configured")
    .attr("aria-label", `${section} configuration`)
    .children(
      h.h2.children("Not configured"),
      h.p.children(
        `${section} has no connected read projection in this UI slice.`,
      ),
      h.p
        .class("muted")
        .children("No sample data or healthy status is substituted."),
    )
