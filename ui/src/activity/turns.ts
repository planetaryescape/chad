import type { ActivityPage, ActivityTurn } from "#domain/activity"
import type { Html } from "@effect/ui/html"
import { Timestamp } from "../components/timestamp.ts"

const outcomeText: Record<NonNullable<ActivityTurn["outcome"]>, string> = {
  answered: "Answered",
  failed: "Failed",
  stopped: "Stopped",
}

const duration = (milliseconds: number) => {
  const seconds = Math.max(0, Math.round(milliseconds / 1000))
  if (seconds < 60) return `${seconds} s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} min ${seconds % 60} s`
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}

const Identifier = <M>(h: Html.H<M>, value: string | null) =>
  value === null
    ? "Not recorded"
    : h.code.class("identifier").attr("title", value).children(value)

export const ActivityTurns = <M>(h: Html.H<M>, page: ActivityPage) =>
  h.div.class("projection-content").children(
    page.turns.length === 0
      ? h.p.class("empty").children("No turns on this page.")
      : h.div.class("record-list").children(
          page.turns.map((turn, index) =>
            h.article
              .key(`${turn.startedAt}:${index}`)
              .class(`read-card turn outcome-${turn.outcome ?? "unfinished"}`)
              .children(
                h.h2.children(
                  turn.outcome === null
                    ? "Unfinished"
                    : outcomeText[turn.outcome],
                ),
                h.dl
                  .class("record-fields")
                  .children(
                    h.div.children(
                      h.dt.children("Started at"),
                      h.dd.children(Timestamp(h, turn.startedAt)),
                    ),
                    h.div.children(
                      h.dt.children("Duration"),
                      h.dd.children(
                        turn.endedAt === null
                          ? "Not recorded"
                          : duration(turn.endedAt - turn.startedAt),
                      ),
                    ),
                    h.div.children(
                      h.dt.children("Model"),
                      h.dd.children(turn.model ?? "Not recorded"),
                    ),
                    h.div.children(
                      h.dt.children("Origin"),
                      h.dd.children(turn.origin ?? "Not recorded"),
                    ),
                    h.div.children(
                      h.dt.children("Session"),
                      h.dd.children(Identifier(h, turn.sessionId)),
                    ),
                    h.div.children(
                      h.dt.children("Turn"),
                      h.dd.children(Identifier(h, turn.id)),
                    ),
                  ),
              ),
          ),
        ),
  )
