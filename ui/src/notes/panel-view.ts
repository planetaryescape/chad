import type { MemorySnapshot, SyncedNote } from "#domain/memory"
import { failureText, type FilterState, type Page } from "#domain/note"
import { Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AppAutocomplete, AppToggleGroup } from "../components/kit.ts"
import { plainExcerpt } from "../components/plain-excerpt.ts"
import { CompactDate } from "../components/timestamp.ts"
import { retainedResult } from "../lifecycle/refresh.ts"
import { AppRoute } from "../routes.ts"
import { NoteEditor } from "./editor.ts"
import {
  Def,
  Message,
  Model,
  noteInputState,
  projectFilterValid,
} from "./panel-state.ts"
import { NoteReader } from "./reader.ts"

const PageBody = Def.fragment(
  (
    h,
    page: Page,
    stale: boolean,
    model: typeof Model.Type,
    syncedNotesById: ReadonlyMap<string, SyncedNote>,
  ) => {
    const activeProject = noteInputState(h.props, model).project.trim()
    const disabled =
      stale ||
      model.saving ||
      model.blocked ||
      model.loadingId !== null ||
      h.queries.notes.waiting
    const showPagination = model.history.length > 0 || page.next !== null
    return h.div.class("notes-list").children(
      h.p
        .class("notes-count-bar")
        .attr("role", "status")
        .children(
          `${page.notes.length} ${page.notes.length === 1 ? "note" : "notes"} · page ${model.history.length + 1}${page.next !== null ? " · more available" : ""}`,
        ),
      page.notes.length === 0 &&
        h.p.class("empty").children("No notes match these filters."),
      page.notes.map((note) => {
        const summary = plainExcerpt(note.excerpt)
        return h.article
          .key(note.id)
          .class(
            model.note?.id === note.id
              ? "note-summary is-open"
              : "note-summary",
          )
          .children(
            h.div
              .class("note-summary-head")
              .children(
                h.h3.children(note.title),
                h.span.class("note-chevron").attr("aria-hidden", "true"),
              ),
            summary !== "" && h.p.class("note-excerpt").children(summary),
            h.div.class("muted note-summary-meta").children(
              note.project !== null &&
                h.button
                  .attr("type", "button")
                  .class(
                    activeProject === note.project
                      ? "project is-clickable is-active"
                      : "project is-clickable",
                  )
                  .attr(
                    "title",
                    activeProject === note.project
                      ? `Clear project filter (${note.project})`
                      : `Filter notes by ${note.project}`,
                  )
                  .on(
                    "click",
                    Message.ClickedProjectPill({ project: note.project }),
                  )
                  .children(note.project),
              note.state === "archived" &&
                h.span.class("note-state-badge").children("Archived"),
              syncedNotesById.has(note.id) &&
                h.span.class("note-memory-badge").children("In memory"),
              h.span
                .class("note-updated")
                .children(CompactDate(h, note.updatedAt)),
            ),
            h.button
              .attr("type", "button")
              .attr("aria-label", `Open note ${note.title}`)
              .disabled(disabled)
              .class("note-open")
              .on("click", Message.OpenedNote({ id: note.id })),
          )
      }),
      showPagination &&
        h.div.class("actions").children(
          h.button
            .attr("type", "button")
            .disabled(disabled || model.history.length === 0)
            .on("click", Message.ClickedPrevious())
            .children("Previous notes"),
          h.button
            .attr("type", "button")
            .disabled(disabled || page.next === null)
            .on("click", Message.ClickedNext())
            .children("Next notes"),
        ),
    )
  },
)

export const View = Def.view((h, model) => {
  const view = noteInputState(h.props, model)
  const validProject = projectFilterValid(view.project)
  const trimmedProject = view.project.trim()
  const hasFilters =
    view.search.trim() !== "" ||
    trimmedProject !== "" ||
    view.state !== "active"
  const activeFilterCount = trimmedProject !== "" ? 1 : 0
  const ready =
    AsyncResult.isSuccess(h.queries.notes) && !h.queries.notes.waiting
  const disabled =
    !ready || model.saving || model.blocked || model.loadingId !== null
  const currentResult = retainedResult(h.queries.notes, model.retained)
  const memoryResult = retainedResult(h.queries.memory, model.memoryRetained)
  const memorySnapshot: MemorySnapshot | null = AsyncResult.match(
    memoryResult,
    {
      onInitial: () => null,
      onSuccess: ({ value }) => value,
      onFailure: ({ previousSuccess }) =>
        Option.match(previousSuccess, {
          onNone: () => null,
          onSome: ({ value }) => value,
        }),
    },
  )
  const syncedNotesById = new Map<string, SyncedNote>(
    (memorySnapshot?.syncedNotes ?? []).map((entry) => [entry.noteId, entry]),
  )
  const projectSet = new Set(model.knownProjects)
  if (AsyncResult.isSuccess(currentResult)) {
    for (const note of currentResult.value.notes) {
      if (note.project !== null && note.project !== "") {
        projectSet.add(note.project)
      }
    }
  }
  if (trimmedProject !== "") projectSet.add(trimmedProject)
  const projectItems = [...projectSet]
    .sort((a, b) => a.localeCompare(b))
    .map((project) => ({ value: project, label: project }))
  const panelClass = [
    "notes-panel",
    model.blocked ? "is-blocked" : "",
    model.filtersOpen ? "is-filters-open" : "",
  ]
    .filter(Boolean)
    .join(" ")
  return h.section
    .class(panelClass)
    .attr("aria-label", "Saved notes")
    .children(
      h.div.class("notes-index").children(
        h.form
          .class("notes-filters")
          .attr("aria-label", "Note filters")
          .on("submit", Message.SubmittedFilters())
          .children(
            h.label.class("search search-field").children(
              h.span.class("icon-search").attr("aria-hidden", "true"),
              h.input
                .attr("type", "search")
                .attr("aria-label", "Search notes")
                .attr("placeholder", "Search notes…")
                .attr("maxlength", "200")
                .value(view.search)
                .disabled(model.saving || model.blocked)
                .on("input", ({ value }) =>
                  Message.UpdatedSearch({ search: value }),
                ),
            ),
            h.div.class("notes-filter-controls").children(
              AppAutocomplete(h, {
                key: "notes-project-filter",
                props: {
                  ariaLabel: "Filter by project",
                  placeholder: "All projects",
                  emptyText:
                    "No loaded project matches — press Enter to search",
                  maxLength: 128,
                  invalid: !validProject,
                  value: view.project,
                  items: projectItems,
                  disabled: model.saving || model.blocked,
                },
                onEmit: {
                  Updated: ({ value, picked }) =>
                    picked
                      ? Message.PickedProject({ project: value })
                      : Message.UpdatedProject({ project: value }),
                },
              }),
            ),
            h.button
              .attr("type", "submit")
              .class("sr-only")
              .disabled(disabled)
              .children("Apply note filters"),
          ),
        h.div.class("actions").children(
          h.button
            .attr("type", "button")
            .class(
              activeFilterCount > 0
                ? "btn-ghost notes-filter-toggle has-active"
                : "btn-ghost notes-filter-toggle",
            )
            .attr("aria-expanded", String(model.filtersOpen))
            .attr(
              "aria-label",
              activeFilterCount > 0
                ? `Filters (${activeFilterCount} active)`
                : "Filters",
            )
            .on("click", Message.ToggledFilters())
            .children(
              h.span.class("icon-filter").attr("aria-hidden", "true"),
              activeFilterCount > 0 &&
                h.span
                  .class("notes-filter-badge")
                  .children(String(activeFilterCount)),
            ),
          h.button
            .attr("type", "button")
            .class("primary new-note-btn")
            .disabled(disabled)
            .on("click", Message.ClickedCapture())
            .children("New note"),
          h.button
            .attr("type", "button")
            .class(
              model.blocked
                ? "notes-refresh-btn is-blocked"
                : "btn-ghost btn-icon notes-refresh-btn",
            )
            .attr(
              "title",
              model.blocked ? "Refresh notes & discard draft" : "Refresh notes",
            )
            .disabled(
              model.saving ||
                model.loadingId !== null ||
                h.queries.notes.waiting,
            )
            .on("click", Message.ClickedRefresh())
            .children(
              h.span.class("icon-refresh").attr("aria-hidden", "true"),
              h.span
                .class(model.blocked ? "notes-refresh-label" : "btn-icon-label")
                .children(
                  model.blocked
                    ? "Refresh notes & discard draft"
                    : "Refresh notes",
                ),
            ),
        ),
        h.div.class("underline-tabs-bar notes-state-bar").children(
          AppToggleGroup<typeof Message.Type, typeof FilterState.Type>(h, {
            key: "note-state",
            className: "underline-tabs",
            value: view.state,
            ariaLabel: "Note state",
            disabled: model.saving || model.blocked,
            items: [
              { value: "active", label: "Active" },
              { value: "archived", label: "Archived" },
              { value: "all", label: "All" },
            ],
            onChange: (state) => Message.UpdatedState({ state }),
          }),
        ),
        hasFilters &&
          h.div
            .class("notes-active-filters")
            .attr("aria-label", "Active note filters")
            .children(
              trimmedProject !== "" &&
                h.span.class("notes-active-project-group").children(
                  h.button
                    .attr("type", "button")
                    .class("filter-chip")
                    .on("click", Message.PickedProject({ project: "" }))
                    .children(
                      `Project: ${trimmedProject}`,
                      h.span.children("×"),
                    ),
                  h.span.class("project-cross-links").children(
                    h.a
                      .class("project-cross-link")
                      .attr(
                        "href",
                        AppRoute.print(
                          AppRoute.Tasks({
                            search: { project: trimmedProject },
                          }),
                        ),
                      )
                      .attr("aria-label", `Tasks for ${trimmedProject}`)
                      .children("Tasks"),
                    h.a
                      .class("project-cross-link")
                      .attr(
                        "href",
                        AppRoute.print(
                          AppRoute.Memory({
                            search: { project: trimmedProject },
                          }),
                        ),
                      )
                      .attr("aria-label", `Memory for ${trimmedProject}`)
                      .children("Memory"),
                  ),
                ),
              view.state !== "active" &&
                h.button
                  .attr("type", "button")
                  .class("filter-chip")
                  .on("click", Message.UpdatedState({ state: "active" }))
                  .children(`State: ${view.state}`, h.span.children("×")),
              view.search.trim() !== "" &&
                h.button
                  .attr("type", "button")
                  .class("filter-chip")
                  .on("click", Message.UpdatedSearch({ search: "" }))
                  .children(
                    `Search: ${view.search.trim()}`,
                    h.span.children("×"),
                  ),
              h.button
                .attr("type", "button")
                .class("clear-filters")
                .disabled(model.saving || model.blocked)
                .on("click", Message.ClickedClearFilters())
                .children("Clear"),
            ),
        !validProject &&
          h.p
            .class("field-hint is-error")
            .attr("role", "status")
            .children(
              "Project filter must start with a letter or digit and use only letters, digits, ., _, : or -.",
            ),
        model.notice !== "" &&
          h.p.class("notice").attr("role", "status").children(model.notice),
        model.error !== null &&
          h.p
            .class("warning")
            .attr("role", "alert")
            .children(failureText[model.error]),
        model.saving && h.p.attr("role", "status").children("Saving note…"),
        model.loadingId !== null &&
          h.p.attr("role", "status").children("Loading full note…"),
        validProject &&
          AsyncResult.match(retainedResult(h.queries.notes, model.retained), {
            onInitial: () =>
              h.p.attr("role", "status").children("Loading saved notes…"),
            onFailure: ({ previousSuccess }) =>
              h.div.children(
                h.p
                  .class("warning")
                  .attr("role", "alert")
                  .children(
                    "Could not refresh notes. Any summaries below are stale; changes are disabled.",
                  ),
                Option.match(previousSuccess, {
                  onNone: () => null,
                  onSome: ({ value }) =>
                    PageBody(h, value, true, model, syncedNotesById),
                }),
              ),
            onSuccess: ({ value }) =>
              PageBody(h, value, false, model, syncedNotesById),
          }),
      ),
      (model.draft !== null || model.note !== null) &&
        h.div.class("notes-sheet").children(
          model.draft !== null &&
            NoteEditor(h, {
              draft: model.draft,
              disabled,
              onDraft: (draft) => Message.UpdatedDraft({ draft }),
              onSubmit: Message.SubmittedDraft(),
              onClose: Message.ClosedEditor(),
            }),
          model.note !== null &&
            model.draft === null &&
            NoteReader(h, {
              note: model.note,
              disabled,
              mode: model.readerMode,
              copied: model.copied,
              memory: {
                configured: memorySnapshot !== null,
                synced: syncedNotesById.get(model.note.id) ?? null,
                pending:
                  model.memorySyncingId === model.note.id
                    ? model.memoryPendingKind
                    : null,
                busy: model.memorySyncingId !== null,
                notice: model.memoryNotice,
                error: model.memoryError,
                onSync: Message.ClickedSyncMemory(),
                onUnsync: Message.ClickedUnsyncMemory(),
              },
              onMode: (mode) => Message.ClickedReaderMode({ mode }),
              onCopy: Message.ClickedCopyNote(),
              onEdit: Message.ClickedEdit(),
              onArchive: Message.ClickedArchive(),
              onRestore: Message.ClickedRestore(),
              onClose: Message.ClosedReader(),
            }),
        ),
    )
})
