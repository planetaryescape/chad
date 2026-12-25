import { failureText, type FilterState, type Page } from "#domain/note"
import { Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AppAutocomplete, AppToggleGroup } from "../components/kit.ts"
import { plainExcerpt } from "../components/plain-excerpt.ts"
import { Timestamp } from "../components/timestamp.ts"
import { retainedResult } from "../lifecycle/refresh.ts"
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
  (h, page: Page, stale: boolean, model: typeof Model.Type) => {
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
            h.h3.children(note.title),
            h.p.class("muted note-summary-meta").children(
              note.project !== null
                ? h.button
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
                    .children(note.project)
                : h.span.class("project none").children("No project"),
              " · ",
              note.state,
              " · ",
              Timestamp(h, note.updatedAt),
            ),
            summary !== "" && h.p.class("note-excerpt").children(summary),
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
  const hasFilters =
    view.search.trim() !== "" ||
    view.project.trim() !== "" ||
    view.state !== "active"
  const ready =
    AsyncResult.isSuccess(h.queries.notes) && !h.queries.notes.waiting
  const disabled =
    !ready || model.saving || model.blocked || model.loadingId !== null
  const currentResult = retainedResult(h.queries.notes, model.retained)
  const projectSet = new Set(model.knownProjects)
  if (AsyncResult.isSuccess(currentResult)) {
    for (const note of currentResult.value.notes) {
      if (note.project !== null && note.project !== "") {
        projectSet.add(note.project)
      }
    }
  }
  if (view.project.trim() !== "") projectSet.add(view.project.trim())
  const projectItems = [...projectSet]
    .sort((a, b) => a.localeCompare(b))
    .map((project) => ({ value: project, label: project }))
  return h.section
    .class("notes-panel")
    .attr("aria-label", "Saved notes")
    .children(
      h.div.class("notes-index").children(
        h.form
          .class("notes-filters")
          .attr("aria-label", "Note filters")
          .on("submit", Message.SubmittedFilters())
          .children(
            h.label.class("search").children(
              h.span.children("Search notes"),
              h.input
                .attr("type", "search")
                .attr("aria-label", "Search notes")
                .attr("placeholder", "Search titles & bodies…")
                .attr("maxlength", "200")
                .value(view.search)
                .disabled(model.saving || model.blocked)
                .on("input", ({ value }) =>
                  Message.UpdatedSearch({ search: value }),
                ),
            ),
            AppAutocomplete(h, {
              key: "notes-project-filter",
              props: {
                label: "Filter by project",
                ariaLabel: "Filter by project",
                placeholder: "All projects",
                emptyText: "No loaded project matches — press Enter to search",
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
            h.div.class("note-state-filter").children(
              h.span.class("filter-label").children("Note state"),
              AppToggleGroup<typeof Message.Type, typeof FilterState.Type>(h, {
                key: "note-state",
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
            h.button
              .attr("type", "submit")
              .disabled(disabled)
              .children("Apply note filters"),
            hasFilters &&
              h.button
                .attr("type", "button")
                .class("clear-filters")
                .disabled(model.saving || model.blocked)
                .on("click", Message.ClickedClearFilters())
                .children("Clear"),
          ),
        h.div.class("actions").children(
          h.button
            .attr("type", "button")
            .class("primary")
            .disabled(disabled)
            .on("click", Message.ClickedCapture())
            .children("New note"),
          h.button
            .attr("type", "button")
            .disabled(
              model.saving ||
                model.loadingId !== null ||
                h.queries.notes.waiting,
            )
            .on("click", Message.ClickedRefresh())
            .children(
              model.blocked ? "Refresh notes & discard draft" : "Refresh notes",
            ),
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
                  onSome: ({ value }) => PageBody(h, value, true, model),
                }),
              ),
            onSuccess: ({ value }) => PageBody(h, value, false, model),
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
