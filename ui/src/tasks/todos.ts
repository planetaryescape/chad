import {
  ErrorEnvelope,
  Operation,
  Todo,
  TodoPage,
  TodosError,
} from "#domain/todo"
import { Context, Effect, Layer, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"

const decodeResponse = <S extends Schema.Constraint>(
  response: HttpClientResponse.HttpClientResponse,
  schema: S,
) => {
  if (response.status >= 200 && response.status < 300) {
    return HttpClientResponse.schemaBodyJson(schema)(response)
  }
  return HttpClientResponse.schemaBodyJson(ErrorEnvelope)(response).pipe(
    Effect.flatMap(({ error }) =>
      Effect.fail(new TodosError({ reason: error.reason })),
    ),
  )
}

export class Todos extends Context.Service<
  Todos,
  {
    readonly list: (after: string | null) => Effect.Effect<TodoPage, TodosError>
    readonly mutate: (
      operation: Operation,
    ) => Effect.Effect<ReadonlyArray<Todo>, TodosError>
  }
>()("chad-ui/Todos") {
  static readonly layer = Layer.effect(
    Todos,
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient

      const list = Effect.fn("Todos.list")(
        function* (after: string | null) {
          const params = new URLSearchParams({ limit: "100" })
          if (after !== null) params.set("after", after)
          const response = yield* client.get(`/api/todos?${params}`, {
            headers: { accept: "application/json" },
          })
          return yield* decodeResponse(response, TodoPage)
        },
        Effect.timeout("15 seconds"),
        Effect.mapError((error) =>
          error instanceof TodosError
            ? error
            : new TodosError({ reason: "unknown" }),
        ),
      )

      const mutate = Effect.fn("Todos.mutate")(
        function* (operation: Operation) {
          const { _tag, ...body } = operation
          const endpoint = {
            Capture: "capture",
            Edit: "edit",
            SetStatus: "set-status",
            Complete: "complete",
            Cancel: "cancel",
            Triage: "triage",
          }[_tag]
          const response = yield* client.execute(
            HttpClientRequest.post(`/api/todos/${endpoint}`).pipe(
              HttpClientRequest.setHeader("accept", "application/json"),
              HttpClientRequest.bodyJsonUnsafe(body),
            ),
          )
          if (_tag === "Triage") {
            return yield* decodeResponse(response, Schema.Array(Todo))
          }
          const task = yield* decodeResponse(response, Todo)
          return [task]
        },
        Effect.timeout("15 seconds"),
        Effect.mapError((error) =>
          error instanceof TodosError
            ? error
            : new TodosError({ reason: "unknown" }),
        ),
      )

      return Todos.of({ list, mutate })
    }),
  )
}
