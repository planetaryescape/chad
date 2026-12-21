import { failureText, FilterState, type Page } from "#domain/note"
import { Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { retainedResult } from "../lifecycle/refresh.ts"
import { plainExcerpt } from "../components/plain-excerpt.ts"
import { NoteEditor } from "./editor.ts"
import { Def, Message, Model } from "./panel-state.ts"
import { NoteReader } from "./reader.ts"

const PageBody = Def.fragment(
  (h, page: Page, stale: boolean, model: typeof Model.Type) => {
    const disabled =
      stale ||
      model.saving ||
      model.blocked ||
      model.loadingId !== null ||
      h.queries.notes.waiting
    return h.div.class("notes-list").children(
      h.p
        .attr("role", "status")
        .children(
          `${page.notes.length} notes · page ${model.history.length + 1}`,
        ),
      page.notes.length === 0 &&
        h.p.class("empty").children("No notes match these filters."),
      page.notes.map((note) =>
        h.article
          .key(note.id)
          .class(
            model.note?.id === note.id
              ? "note-summary is-open"
              : "note-summary",
          )
          .children(
            h.h3.children(note.title),
            h.p
              .class("muted")
              .children(`${note.project ?? "No project"} · ${note.state}`),
            h.p.class("note-excerpt").children(plainExcerpt(note.excerpt)),
            h.button
              .attr("type", "button")
              .attr("aria-label", `Open note ${note.title}`)
              .disabled(disabled)
              .class("note-open")
              .on("click", Message.OpenedNote({ id: note.id })),
          ),
      ),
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
  const ready =
    AsyncResult.isSuccess(h.queries.notes) && !h.queries.notes.waiting
  const disabled =
    !ready || model.saving || model.blocked || model.loadingId !== null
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
            h.label.children(
              h.span.children("Search notes"),
              h.input
                .attr("type", "search")
                .attr("aria-label", "Search notes")
                .attr("maxlength", "200")
                .value(model.search)
                .disabled(model.saving || model.blocked)
                .on("input", ({ value }) =>
                  Message.UpdatedSearch({ search: value }),
                ),
            ),
            h.label.children(
              h.span.children("Filter by project"),
              h.input
                .attr("aria-label", "Filter by project")
                .attr("maxlength", "128")
                .value(model.project)
                .disabled(model.saving || model.blocked)
                .on("input", ({ value }) =>
                  Message.UpdatedProject({ project: value }),
                ),
            ),
            h.label.children(
              h.span.children("Note state"),
              h.select
                .attr("aria-label", "Note state")
                .value(model.state)
                .disabled(model.saving || model.blocked)
                .on("change", ({ value }) =>
                  Message.UpdatedState({
                    state: Option.getOrElse(
                      Schema.decodeUnknownOption(FilterState)(value),
                      () => model.state,
                    ),
                  }),
                )
                .children(
                  ["active", "archived", "all"].map((state) =>
                    h.option.key(state).attr("value", state).children(state),
                  ),
                ),
            ),
            h.button
              .attr("type", "submit")
              .disabled(disabled)
              .children("Apply note filters"),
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
              onEdit: Message.ClickedEdit(),
              onArchive: Message.ClickedArchive(),
              onRestore: Message.ClickedRestore(),
            }),
        ),
    )
})
