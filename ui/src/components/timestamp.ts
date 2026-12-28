import type { Html } from "@effect/ui/html"
import { DateTime, Option } from "effect"

const shortMonths = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const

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

export const CompactDate = <M>(h: Html.H<M>, value: number) =>
  Option.match(DateTime.make(value), {
    onNone: () => h.span.children("Unavailable"),
    onSome: (date) => {
      const iso = DateTime.formatIso(date)
      const month = Number(iso.slice(5, 7))
      const day = Number(iso.slice(8, 10))
      const label =
        month >= 1 && month <= 12
          ? `${shortMonths[month - 1]} ${day}`
          : iso.slice(0, 10)
      return h.time.attr("datetime", iso).attr("title", iso).children(label)
    },
  })

export const DueDate = <M>(h: Html.H<M>, value: number) =>
  Option.match(DateTime.make(value), {
    onNone: () => h.span.children("Unavailable"),
    onSome: (date) => {
      const local = DateTime.toParts(
        DateTime.setZone(date, DateTime.zoneMakeLocal()),
      )
      const time = `${String(local.hour).padStart(2, "0")}:${String(local.minute).padStart(2, "0")}`
      return h.time
        .attr("datetime", DateTime.formatIso(date))
        .children(`${shortMonths[local.month - 1]} ${local.day} ${time}`)
    },
  })
