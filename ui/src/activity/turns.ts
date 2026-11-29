import type { ActivityPage, ActivityTurn } from "#domain/activity"
import type { Html } from "@effect/ui/html"
import { Timestamp } from "../components/timestamp.ts"

const outcomeText: Record<NonNullable<ActivityTurn["outcome"]>, string> = {
  answered: "Answered",
  failed: "Failed",
  stopped: "Stopped",
}

export const ActivityTurns = <M>(h: Html.H<M>, page: ActivityPage) =>
  h.div.class("projection-content").children(
    h.p
      .class("muted")
      .children(
        "Metadata only. Prompts and responses are not read. Unfinished means no recorded outcome, not proof that work is running or queued.",
      ),
    h.p.children(`${page.turns.length} turn records on this page.`),
    page.turns.length === 0 &&
      h.p
        .class("empty")
        .children(
          "No recorded turns on this page. This does not establish host or plugin health.",
        ),
    h.div.class("record-list").children(
      page.turns.map((turn, index) =>
        h.article
          .key(`${turn.startedAt}:${index}`)
          .class("read-card")
          .children(
            h.h2.children(
              turn.outcome === null ? "Unfinished" : outcomeText[turn.outcome],
            ),
            h.dl
              .class("record-fields")
              .children(
                h.div.children(
                  h.dt.children("Turn"),
                  h.dd.children(turn.id ?? "Not recorded"),
                ),
                h.div.children(
                  h.dt.children("Session"),
                  h.dd.children(turn.sessionId ?? "Not recorded"),
                ),
                h.div.children(
                  h.dt.children("Origin"),
                  h.dd.children(turn.origin ?? "Not recorded"),
                ),
                h.div.children(
                  h.dt.children("Model"),
                  h.dd.children(turn.model ?? "Not recorded"),
                ),
                h.div.children(
                  h.dt.children("Started at"),
                  h.dd.children(Timestamp(h, turn.startedAt)),
                ),
                h.div.children(
                  h.dt.children("Ended at"),
                  h.dd.children(
                    turn.endedAt === null
                      ? "Not recorded"
                      : Timestamp(h, turn.endedAt),
                  ),
                ),
              ),
          ),
      ),
    ),
  )
