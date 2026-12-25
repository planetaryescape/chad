import { Todo } from "#domain/todo"
import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing"
import { expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { TasksPanel } from "../src/tasks/panel.ts"
import { firstTask } from "./fixtures.ts"
import { dashboardHost } from "./navigation.ts"

it.effect(
  "captures and completes through native persistence before refreshing the board",
  () =>
    Effect.gen(function* () {
      const saved: Array<Todo> = []
      const endpoints: Array<string> = []
      const api = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request, url) =>
          Effect.sync(() => {
            if (request.method === "GET") {
              return HttpClientResponse.fromWeb(
                request,
                Response.json({ tasks: saved, next: null }),
              )
            }
            endpoints.push(url.pathname)
            expect(request.body._tag).toBe("Uint8Array")
            let body: unknown = null
            if (request.body._tag === "Uint8Array") {
              body = JSON.parse(new TextDecoder().decode(request.body.body))
            }
            if (url.pathname === "/api/todos/capture") {
              expect(body).toEqual({
                id: "new-task",
                title: "Saved task",
                description: "",
                project: null,
                priority: 0,
                sources: [],
              })
              const task = Todo.make({
                ...firstTask,
                id: "new-task",
                title: "Saved task",
                description: "",
                project: null,
                priority: 0,
                revision: 1,
              })
              saved.push(task)
              return HttpClientResponse.fromWeb(request, Response.json(task))
            }
            expect(url.pathname).toBe("/api/todos/complete")
            expect(body).toEqual({ id: "new-task", expectedRevision: 1 })
            const task = Todo.make({
              ...firstTask,
              id: "new-task",
              title: "Saved task",
              status: "done",
              revision: 2,
            })
            saved.splice(0, saved.length, task)
            return HttpClientResponse.fromWeb(request, Response.json(task))
          }),
        ).pipe(
          HttpClient.mapRequest(
            HttpClientRequest.prependUrl("http://127.0.0.1:4320"),
          ),
        ),
      )

      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(TasksPanel, {})
        yield* play
          .expect(HtmlLocator.role("button", { name: "New task" }))
          .toBeDisabled(false)
        yield* play.click(HtmlLocator.role("button", { name: "New task" }))
        yield* play.type(HtmlLocator.label("Task ID"), "new-task")
        yield* play.type(HtmlLocator.label("Title"), "Saved task")
        yield* play.click(HtmlLocator.role("button", { name: "Capture" }))
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Saved task" }))
          .toExist()
        yield* play.click(
          HtmlLocator.role("button", { name: "Complete Saved task" }),
        )
        yield* play.click(
          HtmlLocator.role("button", { name: "Confirm change" }),
        )
        yield* play
          .expect(HtmlLocator.role("heading", { name: "Saved task" }))
          .toExist()
        yield* play
          .expect(HtmlLocator.role("button", { name: "Complete Saved task" }))
          .toBeAbsent()
        yield* play
          .expect(HtmlLocator.role("button", { name: "Edit Saved task" }))
          .toBeAbsent()
        expect(endpoints).toEqual(["/api/todos/capture", "/api/todos/complete"])
        expect(saved[0]?.status).toBe("done")
      }).pipe(Effect.provide(Layer.mergeAll(api, dashboardHost())))
    }),
)
