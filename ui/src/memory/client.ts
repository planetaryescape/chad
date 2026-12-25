import {
  MemoryCommandAck,
  MemoryMutationError,
  type AddMemoryInput,
  type MemoryAction,
} from "#domain/memory"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"

const ErrorBody = Schema.Struct({
  error: Schema.Union([
    Schema.String,
    Schema.Struct({
      reason: Schema.optionalKey(Schema.String),
      message: Schema.optionalKey(Schema.String),
    }),
  ]),
})

const extractDetail = (
  body: unknown,
): {
  readonly reason: string | undefined
  readonly message: string | undefined
} => {
  const decoded = Schema.decodeUnknownOption(ErrorBody)(body)
  if (Option.isNone(decoded)) return { reason: undefined, message: undefined }
  const err = decoded.value.error
  if (typeof err === "string") return { reason: err, message: undefined }
  return { reason: err.reason, message: err.message }
}

const decodeAck = Effect.fnUntraced(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  if (response.status >= 200 && response.status < 300) {
    return yield* HttpClientResponse.schemaBodyJson(MemoryCommandAck)(
      response,
    ).pipe(
      Effect.mapError(() => new MemoryMutationError({ reason: "unknown" })),
    )
  }
  if (response.status === 401 || response.status === 403) {
    return yield* new MemoryMutationError({ reason: "unauthorized" })
  }
  const body = yield* response.json.pipe(
    Effect.catch(() => Effect.succeed(null)),
  )
  const { reason, message } = extractDetail(body)
  const detailField =
    message !== undefined && message.trim() !== "" ? { detail: message } : {}
  if (response.status === 400 || response.status === 422) {
    return yield* new MemoryMutationError({
      reason: "invalid_input",
      ...detailField,
    })
  }
  if (response.status === 503) {
    return yield* new MemoryMutationError({
      reason: reason === "not_configured" ? "not_configured" : "unavailable",
      ...detailField,
    })
  }
  return yield* new MemoryMutationError({
    reason: "unknown",
    ...detailField,
  })
})

const classify = (error: unknown): MemoryMutationError =>
  error instanceof MemoryMutationError
    ? error
    : new MemoryMutationError({ reason: "unavailable" })

export class MemoryClient extends Context.Service<
  MemoryClient,
  {
    readonly add: (
      input: AddMemoryInput,
    ) => Effect.Effect<MemoryCommandAck, MemoryMutationError>
    readonly action: (input: {
      readonly memoryId: string
      readonly action: MemoryAction
    }) => Effect.Effect<MemoryCommandAck, MemoryMutationError>
    readonly syncNote: (
      noteId: string,
    ) => Effect.Effect<MemoryCommandAck, MemoryMutationError>
    readonly unsyncNote: (
      noteId: string,
    ) => Effect.Effect<MemoryCommandAck, MemoryMutationError>
  }
>()("chad-ui/MemoryClient") {
  static readonly layer = Layer.effect(
    MemoryClient,
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient
      const post = (path: string, body: unknown) =>
        client
          .execute(
            HttpClientRequest.post(path).pipe(
              HttpClientRequest.setHeader("accept", "application/json"),
              HttpClientRequest.bodyJsonUnsafe(body),
            ),
          )
          .pipe(
            Effect.flatMap(decodeAck),
            Effect.timeout("15 seconds"),
            Effect.mapError(classify),
          )
      return MemoryClient.of({
        add: Effect.fn("MemoryClient.add")(function* (input: AddMemoryInput) {
          const referenceDate = input.referenceDate?.trim()
          const payload = {
            text: input.text.trim(),
            project: input.project,
            ...(referenceDate !== undefined && referenceDate !== ""
              ? { referenceDate }
              : {}),
          }
          return yield* post("/api/memory/add", payload)
        }),
        action: Effect.fn("MemoryClient.action")(function* (input) {
          return yield* post("/api/memory/action", input)
        }),
        syncNote: Effect.fn("MemoryClient.syncNote")(function* (
          noteId: string,
        ) {
          return yield* post("/api/memory/notes/sync", { noteId })
        }),
        unsyncNote: Effect.fn("MemoryClient.unsyncNote")(function* (
          noteId: string,
        ) {
          return yield* post("/api/memory/notes/unsync", { noteId })
        }),
      })
    }),
  )
}
