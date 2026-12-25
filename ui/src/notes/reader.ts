import type { Note } from "#domain/note"
import type { Html } from "@effect/ui/html"
import { Timestamp } from "../components/timestamp.ts"

export const NoteReader = <M>(
  h: Html.H<M>,
  options: {
    readonly note: Note
    readonly disabled: boolean
    readonly onEdit: M
    readonly onArchive: M
    readonly onRestore: M
    readonly onClose: M
  },
) => {
  const { note, disabled } = options
  return h.article
    .class("note-reader")
    .attr("aria-label", "Saved note")
    .children(
      h.div
        .class("note-reader-header")
        .children(
          h.div
            .class("note-reader-heading")
            .children(
              h.code.class("serial").attr("title", note.id).children(note.id),
              h.h2.children(note.title),
            ),
          h.button
            .attr("type", "button")
            .class("note-close")
            .attr("aria-label", "Close note")
            .on("click", options.onClose)
            .children("Close"),
        ),
      h.p
        .class("muted note-reader-meta")
        .children(
          h.span
            .class(note.project === null ? "project none" : "project")
            .children(note.project ?? "No project"),
          " · ",
          note.state,
          " · ",
          `revision ${note.revision}`,
          " · Updated ",
          Timestamp(h, note.updatedAt),
        ),
      h.div
        .class("actions")
        .children(
          h.button
            .attr("type", "button")
            .disabled(disabled)
            .on("click", options.onEdit)
            .children("Edit note"),
          note.state === "active"
            ? h.button
                .attr("type", "button")
                .disabled(disabled)
                .on("click", options.onArchive)
                .children("Archive note")
            : h.button
                .attr("type", "button")
                .disabled(disabled)
                .on("click", options.onRestore)
                .children("Restore note"),
        ),
      h.h3.children("Markdown source"),
      h.pre
        .attr("aria-label", "Saved Markdown")
        .class("note-body")
        .children(note.body || "No content recorded."),
    )
}
