import { failureText, type TodoPage } from "#domain/todo"
import { Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { TaskBoard } from "./board.ts"
import { TaskEditor } from "./editor.ts"
import {
  TasksPanelDef,
  TasksPanelMessage as Message,
  TasksPanelModel,
} from "./panel-state.ts"

const PageBody = TasksPanelDef.fragment(
  (h, page: TodoPage, stale: boolean, model: typeof TasksPanelModel.Type) => {
    const disabled =
      stale || h.queries.todos.waiting || model.saving || model.blocked
    return h.div.children(
      h.div
        .class("page-summary")
        .children(
          h.p
            .attr("role", "status")
            .children(
              `${page.tasks.length} tasks on page ${model.history.length + 1}. Search and selection apply only to this page.`,
            ),
          page.next !== null &&
            h.p
              .class("muted")
              .children("More saved tasks are available on the next page."),
        ),
      model.selected.length > 0 &&
        h.div
          .class("batch-bar")
          .attr("aria-label", "Selected task actions")
          .children(
            h.p.children(`${model.selected.length} selected on this page`),
            h.div.class("actions").children(
              h.button
                .attr("type", "button")
                .disabled(disabled)
                .on("click", Message.ClickedBatch({ action: "Complete" }))
                .children("Complete selected"),
              h.button
                .attr("type", "button")
                .disabled(disabled)
                .on("click", Message.ClickedBatch({ action: "Cancel" }))
                .children("Cancel selected"),
              h.button
                .attr("type", "button")
                .disabled(disabled)
                .on("click", Message.ClickedBatch({ action: "todo" }))
                .children("Backlog selected"),
              h.button
                .attr("type", "button")
                .disabled(disabled)
                .on("click", Message.ClickedBatch({ action: "in_progress" }))
                .children("In progress selected"),
              h.button
                .attr("type", "button")
                .disabled(disabled)
                .on("click", Message.ClickedBatch({ action: "waiting" }))
                .children("Waiting selected"),
            ),
          ),
      TaskBoard(h, {
        props: {
          tasks: page.tasks,
          search: model.search,
          layout: model.layout,
          selected: model.selected,
          disabled,
        },
        onEmit: {
          ToggledSelection: ({ id }) => Message.ToggledTaskSelection({ id }),
          RequestedEdit: ({ id }) => Message.RequestedTaskEdit({ id }),
          RequestedComplete: ({ id }) => Message.RequestedTaskComplete({ id }),
          RequestedCancel: ({ id }) => Message.RequestedTaskCancel({ id }),
          RequestedStatus: ({ id, status }) =>
            Message.RequestedTaskStatus({ id, status }),
        },
      }),
      h.div.class("pagination").children(
        h.button
          .attr("type", "button")
          .disabled(disabled || model.history.length === 0)
          .on("click", Message.ClickedPrevious())
          .children("Previous page"),
        h.button
          .attr("type", "button")
          .disabled(disabled || page.next === null)
          .on("click", Message.ClickedNext())
          .children("Next page"),
      ),
    )
  },
)

export const TasksPanelView = TasksPanelDef.view((h, model) => {
  const ready =
    AsyncResult.isSuccess(h.queries.todos) && !h.queries.todos.waiting
  const disabled = model.saving || model.blocked || !ready
  const pending = model.pending
  return h.section
    .class("tasks-panel")
    .attr("aria-label", "Saved tasks")
    .children(
      h.div.class("toolbar").children(
        h.label.class("search").children(
          h.span.children("Search this page"),
          h.input
            .attr("type", "search")
            .attr("aria-label", "Search this page")
            .value(model.search)
            .on("input", ({ value }) =>
              Message.UpdatedSearch({ search: value }),
            ),
        ),
        h.div.class("actions").children(
          h.button
            .attr("type", "button")
            .attr("aria-pressed", String(model.layout === "board"))
            .on("click", Message.ClickedLayout({ layout: "board" }))
            .children("Board"),
          h.button
            .attr("type", "button")
            .attr("aria-pressed", String(model.layout === "list"))
            .on("click", Message.ClickedLayout({ layout: "list" }))
            .children("List"),
          h.button
            .attr("type", "button")
            .class("primary")
            .disabled(disabled)
            .on("click", Message.ClickedCapture())
            .children("New task"),
          h.button
            .attr("type", "button")
            .disabled(model.saving || h.queries.todos.waiting)
            .on("click", Message.ClickedRefresh())
            .children(
              model.blocked ? "Refresh & discard draft" : "Refresh tasks",
            ),
        ),
      ),
      h.p
        .class("muted")
        .children(
          "Task statuses record intent and progress. Changing a status never starts work.",
        ),
      model.notice !== "" &&
        h.p.class("notice").attr("role", "status").children(model.notice),
      model.error !== null &&
        h.p
          .class("warning")
          .attr("role", "alert")
          .children(failureText[model.error]),
      model.saving &&
        h.p.attr("role", "status").children("Saving to the native task store…"),
      model.draft !== null &&
        TaskEditor(h, {
          draft: model.draft,
          disabled,
          onDraft: (draft) => Message.UpdatedDraft({ draft }),
          onSubmit: Message.SubmittedDraft(),
          onClose: Message.ClosedEditor(),
        }),
      pending !== null &&
        h.section
          .class("confirmation")
          .attr("aria-label", "Confirm task change")
          .children(
            h.h2.children("Confirm task change"),
            h.p.children(
              pending._tag === "Triage"
                ? `Apply this triage to ${pending.changes.length} selected tasks?`
                : `Apply ${pending._tag.toLocaleLowerCase()} to task ${pending.id}?`,
            ),
            pending._tag === "SetStatus" &&
              h.p.children(`New saved status: ${pending.status}`),
            pending._tag === "Triage" &&
              h.ul.children(
                pending.changes.map((change) =>
                  h.li
                    .key(change.id)
                    .children(
                      `${change.id}: ${change._tag}`,
                      change._tag === "SetStatus" && ` (${change.status})`,
                    ),
                ),
              ),
            h.p
              .class("muted")
              .children(
                "This changes saved task records only. It does not start work.",
              ),
            h.div
              .class("actions")
              .children(
                h.button
                  .attr("type", "button")
                  .class("primary")
                  .disabled(disabled)
                  .on("click", Message.ConfirmedChange())
                  .children("Confirm change"),
                h.button
                  .attr("type", "button")
                  .disabled(model.saving)
                  .on("click", Message.DismissedChange())
                  .children("Keep unchanged"),
              ),
          ),
      AsyncResult.match(h.queries.todos, {
        onInitial: () =>
          h.p.attr("role", "status").children("Loading saved tasks…"),
        onFailure: ({ previousSuccess }) =>
          h.div.children(
            h.p
              .class("warning")
              .attr("role", "alert")
              .children(
                "Could not refresh saved tasks. Any tasks below are from the last successful read; changes are disabled.",
              ),
            Option.match(previousSuccess, {
              onNone: () => null,
              onSome: ({ value }) => PageBody(h, value, true, model),
            }),
          ),
        onSuccess: ({ value }) => PageBody(h, value, false, model),
      }),
    )
})
