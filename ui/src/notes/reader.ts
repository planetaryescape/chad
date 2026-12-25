import type { MemoryNotePending, SyncedNote } from "#domain/memory"
import type { Note } from "#domain/note"
import type { Html } from "@effect/ui/html"
import { AppToggleGroup } from "../components/kit.ts"
import { Timestamp } from "../components/timestamp.ts"
import { AppRoute } from "../routes.ts"
import { MarkdownBody } from "./markdown.ts"

const syncedBadgeLabel = (synced: SyncedNote): string => {
  if (synced.queued > 0 && synced.memories === 0) {
    return "Synced to memory · Extracting…"
  }
  const countLabel = `${synced.memories} ${synced.memories === 1 ? "memory" : "memories"}`
  if (synced.queued > 0) {
    return `Synced to memory · ${countLabel} · Extracting…`
  }
  return `Synced to memory · ${countLabel}`
}

export const NoteReader = <M>(
  h: Html.H<M>,
  options: {
    readonly note: Note
    readonly disabled: boolean
    readonly mode: "rendered" | "source"
    readonly copied: boolean
    readonly memory: {
      readonly configured: boolean
      readonly synced: SyncedNote | null
      readonly pending: MemoryNotePending | null
      readonly busy: boolean
      readonly notice: string
      readonly error: string | null
      readonly onSync: M
      readonly onUnsync: M
    }
    readonly onMode: (mode: "rendered" | "source") => M
    readonly onCopy: M
    readonly onEdit: M
    readonly onArchive: M
    readonly onRestore: M
    readonly onClose: M
  },
) => {
  const { note, disabled, memory } = options
  const effectivePending = memory.pending ?? memory.synced?.pending ?? null
  const syncControlDisabled =
    disabled || memory.busy || effectivePending !== null
  const isSynced = memory.synced !== null

  const renderMemoryBadge = () => {
    if (!memory.configured) return null
    if (effectivePending === "sync") {
      return h.span
        .class("note-memory-badge is-pending")
        .attr("role", "status")
        .children("Syncing…")
    }
    if (effectivePending === "unsync") {
      return h.span
        .class("note-memory-badge is-pending")
        .attr("role", "status")
        .children("Removing…")
    }
    if (memory.synced !== null) {
      return h.span
        .class("note-memory-badge is-synced")
        .children(syncedBadgeLabel(memory.synced))
    }
    return null
  }

  const renderMemoryAction = () => {
    if (!memory.configured) return null
    if (isSynced) {
      return h.button
        .attr("type", "button")
        .disabled(syncControlDisabled)
        .on("click", memory.onUnsync)
        .children("Unsync memory")
    }
    return h.button
      .attr("type", "button")
      .disabled(syncControlDisabled || note.state === "archived")
      .attr(
        "title",
        note.state === "archived"
          ? "Restore this note before syncing to memory"
          : "Sync this note to Asphodel memory",
      )
      .on("click", memory.onSync)
      .children("Sync to memory")
  }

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
      h.div.class("muted note-reader-meta").children(
        h.span
          .class(note.project === null ? "project none" : "project")
          .children(note.project ?? "No project"),
        note.project !== null &&
          h.span.class("project-cross-links").children(
            h.a
              .class("project-cross-link")
              .attr(
                "href",
                AppRoute.print(
                  AppRoute.Tasks({ search: { project: note.project } }),
                ),
              )
              .attr("aria-label", `Tasks for ${note.project}`)
              .children("Tasks"),
            h.a
              .class("project-cross-link")
              .attr(
                "href",
                AppRoute.print(
                  AppRoute.Memory({ search: { project: note.project } }),
                ),
              )
              .attr("aria-label", `Memory for ${note.project}`)
              .children("Memory"),
          ),
        h.span.children(
          `· ${note.state} · revision ${note.revision} · Updated `,
          Timestamp(h, note.updatedAt),
        ),
        renderMemoryBadge(),
      ),
      memory.notice !== "" &&
        h.p.class("notice").attr("role", "status").children(memory.notice),
      memory.error !== null &&
        h.p.class("warning").attr("role", "alert").children(memory.error),
      h.div.class("note-reader-bar").children(
        AppToggleGroup(h, {
          key: "note-view-mode",
          value: options.mode,
          ariaLabel: "Note view mode",
          items: [
            { value: "rendered", label: "Preview" },
            { value: "source", label: "Source" },
          ],
          onChange: (mode) => options.onMode(mode),
        }),
        h.div.class("actions").children(
          renderMemoryAction(),
          h.button
            .attr("type", "button")
            .on("click", options.onCopy)
            .children(options.copied ? "Copied" : "Copy"),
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
      ),
      options.mode === "source"
        ? h.div.class("note-source-pane").children(
            h.h3.children("Markdown source"),
            h.pre
              .attr("aria-label", "Saved Markdown")
              .class("note-body")
              .children(note.body || "No content recorded."),
          )
        : MarkdownBody(h, note.body),
    )
}
