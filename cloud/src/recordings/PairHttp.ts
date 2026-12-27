import { Effect, Match, Redacted, Schema } from "effect"
import { InputError, jsonInput } from "../http/Input.ts"
import { Devices } from "./Devices.ts"
import { PairInput, RecordingError, RecordingId } from "./Model.ts"

const json = (value: unknown, status = 200) =>
  Response.json(value, {
    status,
    headers: {
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  })

const failure = (reason: string, status: number) =>
  json({ error: { reason } }, status)

export const recordingFailure = (error: RecordingError) =>
  Match.value(error.reason).pipe(
    Match.when("unauthorized", () => failure("unauthorized", 401)),
    Match.when("forbidden", () => failure("forbidden", 403)),
    Match.when("invalid", () => failure("invalid", 400)),
    Match.when("not_found", () => failure("not_found", 404)),
    Match.when("conflict", () => failure("conflict", 409)),
    Match.when("too_large", () => failure("too_large", 413)),
    Match.when("rate_limited", () => failure("rate_limited", 429)),
    Match.when("unavailable", () => failure("unavailable", 503)),
    Match.exhaustive,
  )

const inputFailure = (error: InputError) =>
  Match.value(error.reason).pipe(
    Match.when("invalid_input", () => failure("invalid_input", 400)),
    Match.when("body_too_large", () => failure("body_too_large", 413)),
    Match.when("unsupported_media_type", () =>
      failure("unsupported_media_type", 415),
    ),
    Match.exhaustive,
  )

export const recordingCredentials = Effect.fnUntraced(function* (
  request: Request,
) {
  const id = request.headers.get("x-chad-recording-device")
  const authorization = request.headers.get("authorization")
  const match = authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)
  const token = match?.[1]
  if (id === null || !Schema.is(RecordingId)(id) || token === undefined) {
    return yield* new RecordingError({ reason: "unauthorized" })
  }
  return { id, token: Redacted.make(token) }
})

export const makePairHandler = Effect.fn("RecordingPairHttp.makeHandler")(
  function* () {
    const devices = yield* Devices
    return Effect.fn("RecordingPairHttp.handle")(
      function* (request: Request) {
        const path = new URL(request.url).pathname
        if (path === "/v1/pair") {
          if (request.method !== "POST")
            return failure("method_not_allowed", 405)
          return json(
            yield* devices.begin(yield* jsonInput(request, PairInput, 4096)),
            201,
          )
        }
        if (path === "/v1/device") {
          if (request.method !== "DELETE")
            return failure("method_not_allowed", 405)
          const auth = yield* recordingCredentials(request)
          yield* devices.revoke(auth.id, auth.token)
          return json({ revoked: true })
        }
        const match = path.match(/^\/v1\/pair\/([^/]+)\/status$/)
        if (match === null) return undefined
        if (request.method !== "POST") return failure("method_not_allowed", 405)
        const auth = yield* recordingCredentials(request)
        if (match[1] !== auth.id)
          return yield* new RecordingError({ reason: "unauthorized" })
        return json(yield* devices.status(auth.id, auth.token))
      },
      Effect.catchTag("RecordingError", (error) =>
        Effect.succeed(recordingFailure(error)),
      ),
      Effect.catchTag("InputError", (error) =>
        Effect.succeed(inputFailure(error)),
      ),
    )
  },
)
