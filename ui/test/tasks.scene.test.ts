import { Operation } from "#domain/todo"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { it } from "@effect/vitest"
import { Effect } from "effect"
import { TaskBoard, TaskBoardEvents } from "../src/tasks/board.ts"
import { MutateTodos, TasksPanelNoDeps } from "../src/tasks/panel.ts"
import { TasksPanelMessage } from "../src/tasks/panel-state.ts"
import { firstPage, firstTask } from "./fixtures.ts"

it.effect(
  "submits one revision-checked edit and preserves the draft on conflict",
  () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(TasksPanelNoDeps, {})
      scene
        .loaded("todos", firstPage)
        .childEmit(
          TaskBoard,
          TaskBoardEvents.RequestedEdit({ id: firstTask.id }),
        )
        .type(HtmlLocator.label("Title"), "Revised task title")
        .click(HtmlLocator.role("button", { name: "Save changes" }))
        .expectExact(
          MutateTodos.make({
            operation: Operation.Edit({
              id: firstTask.id,
              expectedRevision: firstTask.revision,
              title: "Revised task title",
              description: firstTask.description,
              project: firstTask.project,
              priority: firstTask.priority,
            }),
          }),
        )
        .expect(HtmlLocator.role("button", { name: "Save changes" }))
        .toBeDisabled()
        .resolve(
          MutateTodos,
          TasksPanelMessage.FailedMutateTodos({ reason: "conflict" }),
        )
        .expect(HtmlLocator.role("alert"))
        .toHaveText(/changed elsewhere/)
        .expect(HtmlLocator.label("Title"))
        .toHaveValue("Revised task title")
        .expect(HtmlLocator.role("button", { name: "Save changes" }))
        .toBeDisabled()
        .expectNone()
    }),
)
