import { Effect, Schema } from "effect"
import { Devices } from "./Devices.ts"
import { RecordingMedia, Upload } from "./Media.ts"
import * as M from "./Model.ts"
import { recordingCredentials, recordingFailure } from "./PairHttp.ts"

export const privateJson = (value: unknown, status = 200) =>
  Response.json(value, {
    status,
    headers: {
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  })

const decode = <A>(schema: Schema.ConstraintDecoder<A>, input: unknown) =>
  Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(input).pipe(
    Effect.mapError(() => new M.RecordingError({ reason: "invalid" })),
  )

export const makeMediaHandler = Effect.fn("RecordingHttp.makeHandler")(
  function* () {
    const devices = yield* Devices
    const media = yield* RecordingMedia
    return Effect.fn("RecordingHttp.handle")(
      function* (request: Request) {
        const url = new URL(request.url)
        if (
          url.pathname !== "/v1/recordings" &&
          !url.pathname.startsWith("/v1/recordings/")
        )
          return undefined
        const auth = yield* recordingCredentials(request)
        yield* devices.authenticate(auth.id, auth.token)
        if (url.pathname === "/v1/recordings") {
          if (request.method !== "GET")
            return privateJson({ error: { reason: "method_not_allowed" } }, 405)
          const page = yield* decode(
            Schema.Struct({
              after: Schema.Union([Schema.Literal(""), M.RecordingId]),
              limit: Schema.NumberFromString.check(
                Schema.isInt(),
                Schema.isBetween({ minimum: 1, maximum: 100 }),
              ),
            }),
            {
              after: url.searchParams.get("after") ?? "",
              limit: url.searchParams.get("limit") ?? "50",
            },
          )
          return privateJson(yield* media.list(page.after, page.limit))
        }
        const match = url.pathname.match(
          /^\/v1\/recordings\/([^/]+)(\/content)?$/,
        )
        const id = yield* decode(M.RecordingId, match?.[1])
        if (match?.[2] !== undefined) {
          if (request.method !== "GET")
            return privateJson({ error: { reason: "method_not_allowed" } }, 405)
          const partial = request.headers.has("range")
          const object = yield* media.content(
            id,
            partial ? request.headers : undefined,
          )
          const headers = new Headers({
            "cache-control": "private, no-store",
            "x-content-type-options": "nosniff",
            "content-disposition": `attachment; filename="${id}.${object.httpMetadata?.contentType === "audio/mp4" ? "m4a" : "wav"}"`,
          })
          object.writeHttpMetadata(headers)
          headers.set("etag", object.httpEtag)
          if (partial && object.range) {
            let offset = 0
            let length = object.size
            if ("suffix" in object.range && object.range.suffix !== undefined) {
              length = Math.min(object.range.suffix, object.size)
              offset = object.size - length
            } else {
              if ("offset" in object.range) offset = object.range.offset ?? 0
              if ("length" in object.range)
                length = object.range.length ?? object.size
              length = Math.min(length, object.size - offset)
            }
            headers.set(
              "content-range",
              `bytes ${offset}-${offset + length - 1}/${object.size}`,
            )
            headers.set("content-length", String(length))
            return new Response(object.body, { status: 206, headers })
          }
          headers.set("content-length", String(object.size))
          return new Response(object.body, { headers })
        }
        if (request.method === "GET") return privateJson(yield* media.get(id))
        if (request.method === "DELETE") {
          return yield* new M.RecordingError({ reason: "forbidden" })
        }
        if (request.method !== "PUT")
          return privateJson({ error: { reason: "method_not_allowed" } }, 405)
        const bytesHeader = request.headers.get("content-length")
        if (bytesHeader === null)
          return yield* new M.RecordingError({ reason: "invalid" })
        const bytes = yield* decode(
          Schema.NumberFromString.check(Schema.isInt()),
          bytesHeader,
        )
        if (bytes > M.maxRecordingBytes)
          return yield* new M.RecordingError({ reason: "too_large" })
        const linkedID = request.headers.get("x-chad-recording-linked-id")
        const input = yield* decode(Upload, {
          id,
          bytes,
          sha256: request.headers.get("x-chad-recording-sha256"),
          kind: request.headers.get("x-chad-recording-kind"),
          createdAt: yield* decode(
            Schema.NumberFromString.check(
              Schema.isInt(),
              Schema.isGreaterThanOrEqualTo(0),
            ),
            request.headers.get("x-chad-recording-created-at"),
          ),
          contentType: request.headers.get("content-type"),
          ...(linkedID === null ? {} : { linkedID }),
        })
        if (request.body === null)
          return yield* new M.RecordingError({ reason: "invalid" })
        return privateJson(yield* media.upload(input, request.body))
      },
      Effect.catchTag("RecordingError", (error) =>
        Effect.succeed(recordingFailure(error)),
      ),
    )
  },
)
