import type { Note } from "#domain/note"
import type { Html } from "@effect/ui/html"

export const NoteReader = <M>(
  h: Html.H<M>,
  options: {
    readonly note: Note
    readonly disabled: boolean
    readonly onEdit: M
    readonly onArchive: M
    readonly onRestore: M
  },
) => {
  const { note, disabled } = options
  return h.article
    .class("note-reader")
    .attr("aria-label", "Saved note")
    .children(
      h.h2.children(note.title),
      h.p
        .class("muted")
        .children(
          `${note.project ?? "No project"} · ${note.state} · revision ${note.revision}`,
        ),
      h.p
        .class("muted")
        .children(
          `ID: ${note.id} · Updated ${new Date(note.updatedAt).toISOString()}`,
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
        .children(note.body),
    )
}
