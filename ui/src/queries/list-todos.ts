import { FailureReason, TodoPage, TodosTag } from "#domain/todo"
import { Query } from "@effect/ui"
import { Effect, Layer, Schema } from "effect"
import { Todos } from "../tasks/todos.ts"
import { refreshPolicy } from "../lifecycle/refresh.ts"

export class ListTodos extends Query.Service<ListTodos>()("chad-ui/ListTodos", {
  args: { after: Schema.NullOr(Schema.String) },
  success: TodoPage,
  error: FailureReason,
  ...refreshPolicy,
  tags: [TodosTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const todos = yield* Todos
      return ({ after }) =>
        todos.list(after).pipe(Effect.mapError((error) => error.reason))
    }),
  ).pipe(Layer.provide(Todos.layer))
}
