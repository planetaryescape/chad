import { Effect, Schema } from "effect"

export class InputError extends Schema.TaggedError<InputError>()("InputError", {
  reason: Schema.Literals([
    "invalid_input",
    "body_too_large",
    "unsupported_media_type",
  ]),
}) {}

type Body =
  | { readonly _tag: "Text"; readonly text: string }
  | { readonly _tag: "TooLarge" }

export const boundedText = Effect.fnUntraced(function* (
  request: Request,
  maximum: number,
) {
  if (request.body === null) return ""
  const body = request.body
  const result = yield* Effect.acquireUseRelease(
    Effect.try({
      try: () => body.getReader(),
      catch: () => new InputError({ reason: "invalid_input" }),
    }),
    (reader) =>
      Effect.tryPromise({
        try: async (): Promise<Body> => {
          const chunks: Uint8Array[] = []
          let size = 0
          while (true) {
            const chunk = await reader.read()
            if (chunk.done) break
            size += chunk.value.byteLength
            if (size > maximum) {
              return { _tag: "TooLarge" }
            }
            chunks.push(chunk.value)
          }
          const bytes = new Uint8Array(size)
          let offset = 0
          for (const chunk of chunks) {
            bytes.set(chunk, offset)
            offset += chunk.byteLength
          }
          return {
            _tag: "Text",
            text: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
          }
        },
        catch: () => new InputError({ reason: "invalid_input" }),
      }),
    (reader) =>
      Effect.tryPromise({
        try: () => reader.cancel(),
        catch: () => new InputError({ reason: "invalid_input" }),
      }).pipe(
        Effect.ignore,
        Effect.andThen(Effect.sync(() => reader.releaseLock())),
      ),
  )
  if (result._tag === "TooLarge") {
    return yield* new InputError({ reason: "body_too_large" })
  }
  return result.text
})

export const jsonInput = Effect.fnUntraced(function* <A>(
  request: Request,
  schema: Schema.ConstraintDecoder<A>,
  maximum: number = 64 * 1024,
) {
  const contentType = request.headers
    .get("content-type")
    ?.split(";")[0]
    ?.trim()
    .toLowerCase()
  if (contentType !== "application/json") {
    return yield* new InputError({ reason: "unsupported_media_type" })
  }
  const text = yield* boundedText(request, maximum)
  const value: unknown = yield* Effect.try({
    try: () => JSON.parse(text),
    catch: () => new InputError({ reason: "invalid_input" }),
  })
  return yield* Schema.decodeUnknownEffect(schema, {
    onExcessProperty: "error",
  })(value).pipe(
    Effect.mapError(() => new InputError({ reason: "invalid_input" })),
  )
})
