import type { Html } from "@effect/ui/html"
import { DateTime, Option } from "effect"

export const Timestamp = <M>(h: Html.H<M>, value: number) =>
  Option.match(DateTime.make(value), {
    onNone: () => h.span.children("Unavailable timestamp"),
    onSome: (date) => {
      const iso = DateTime.formatIso(date)
      return h.time
        .attr("datetime", iso)
        .attr("title", iso)
        .children(`${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`)
    },
  })
