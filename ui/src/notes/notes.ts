import {
  ErrorEnvelope,
  Note,
  NotesError,
  Page,
  type List,
  type Operation,
} from "#domain/note"
import { Context, Effect, Layer, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"

const decode = <S extends Schema.Constraint>(
  response: HttpClientResponse.HttpClientResponse,
  schema: S,
) => {
  if (response.status >= 200 && response.status < 300) {
    return HttpClientResponse.schemaBodyJson(schema)(response)
  }
  return HttpClientResponse.schemaBodyJson(ErrorEnvelope)(response).pipe(
    Effect.flatMap(({ error }) =>
      Effect.fail(new NotesError({ reason: error.reason })),
    ),
  )
}
const classify = (error: unknown) =>
  error instanceof NotesError ? error : new NotesError({ reason: "unknown" })

export class Notes extends Context.Service<
  Notes,
  {
    readonly list: (input: List) => Effect.Effect<Page, NotesError>
    readonly get: (id: string) => Effect.Effect<Note, NotesError>
    readonly mutate: (operation: Operation) => Effect.Effect<Note, NotesError>
  }
>()("chad-ui/Notes") {
  static readonly layer = Layer.effect(
    Notes,
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient
      return Notes.of({
        list: Effect.fn("Notes.list")(
          function* (input: List) {
            const params = new URLSearchParams({
              limit: "100",
              state: input.state,
            })
            if (input.after !== null) params.set("after", input.after)
            if (input.query.trim() !== "")
              params.set("query", input.query.trim())
            if (input.project.trim() !== "")
              params.set("project", input.project.trim())
            const response = yield* client.get(`/api/notes?${params}`, {
              headers: { accept: "application/json" },
            })
            return yield* decode(response, Page)
          },
          Effect.timeout("15 seconds"),
          Effect.mapError(classify),
        ),
        get: Effect.fn("Notes.get")(
          function* (id: string) {
            const params = new URLSearchParams({ id })
            const response = yield* client.get(`/api/notes/get?${params}`, {
              headers: { accept: "application/json" },
            })
            return yield* decode(response, Note)
          },
          Effect.timeout("15 seconds"),
          Effect.mapError(classify),
        ),
        mutate: Effect.fn("Notes.mutate")(
          function* (operation: Operation) {
            const { _tag, ...body } = operation
            const endpoint = {
              Capture: "capture",
              Edit: "edit",
              Archive: "archive",
              Restore: "restore",
            }[_tag]
            const response = yield* client.execute(
              HttpClientRequest.post(`/api/notes/${endpoint}`).pipe(
                HttpClientRequest.setHeader("accept", "application/json"),
                HttpClientRequest.bodyJsonUnsafe(body),
              ),
            )
            return yield* decode(response, Note)
          },
          Effect.timeout("15 seconds"),
          Effect.mapError(classify),
        ),
      })
    }),
  )
}
