import { FailureReason, TodoFilters, TodoPage, TodosTag } from "#domain/todo"
import { Query } from "@effect/ui"
import { Effect, Layer } from "effect"
import { Todos } from "../tasks/todos.ts"
import { refreshPolicy } from "../lifecycle/refresh.ts"

export class ListTodos extends Query.Service<ListTodos>()("chad-ui/ListTodos", {
  args: TodoFilters,
  success: TodoPage,
  error: FailureReason,
  ...refreshPolicy,
  tags: [TodosTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const todos = yield* Todos
      return (input) =>
        todos.list(input).pipe(Effect.mapError((error) => error.reason))
    }),
  ).pipe(Layer.provide(Todos.layer))
}
