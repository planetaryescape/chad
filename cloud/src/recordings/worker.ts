import { Effect, Layer, Redacted, Schema } from "effect"
import { HttpEffect, HttpServerResponse } from "effect/http"
import { layer as cloudflareTracing } from "@alchemy.run/cloudflare/Workers/CloudflareTracer"
import { CredentialCrypto } from "../auth/Authentication.ts"
import { CredentialCryptoLive } from "../auth/Crypto.ts"
import { D1Binding } from "../storage/D1.ts"
import { Devices, DevicesRuntime } from "./Devices.ts"
import { makeMediaHandler, privateJson } from "./Http.ts"
import { RecordingBucket, RecordingMedia } from "./Media.ts"
import { RecordingError, RecordingId } from "./Model.ts"
import { makePairHandler, recordingFailure } from "./PairHttp.ts"

export interface RecordingWorkerEnv {
  readonly DB: D1Database
  readonly BUCKET: R2Bucket
  readonly OWNER_API_TOKEN: string
}

const makeHandler = Effect.fn("RecordingWorker.makeHandler")(function* (
  ownerToken: Redacted.Redacted<string>,
) {
  const devices = yield* Devices
  const crypto = yield* CredentialCrypto
  const ownerHash = yield* crypto
    .hash(ownerToken)
    .pipe(Effect.mapError(() => new RecordingError({ reason: "unavailable" })))
  const pair = yield* makePairHandler()
  const media = yield* makeMediaHandler()
  const store = yield* RecordingMedia
  return Effect.fn("RecordingWorker.handle")(function* (request: Request) {
    const path = new URL(request.url).pathname
    if (path.startsWith("/admin/")) {
      const authorization = request.headers.get("authorization")
      if (
        authorization === null ||
        !authorization.startsWith("Bearer ") ||
        authorization.length <= 7 ||
        authorization.length > 8192
      ) {
        return yield* new RecordingError({ reason: "unauthorized" })
      }
      const received = yield* crypto
        .hash(Redacted.make(authorization.slice(7)))
        .pipe(
          Effect.mapError(() => new RecordingError({ reason: "unavailable" })),
        )
      if (!crypto.matches(ownerHash, received))
        return yield* new RecordingError({ reason: "unauthorized" })
      const recording = path.match(/^\/admin\/recordings\/([^/]+)$/)
      if (recording !== null) {
        const id = yield* Schema.decodeUnknownEffect(RecordingId)(
          recording[1],
        ).pipe(Effect.mapError(() => new RecordingError({ reason: "invalid" })))
        if (request.method !== "DELETE")
          return privateJson({ error: { reason: "method_not_allowed" } }, 405)
        yield* store.remove(id)
        return privateJson({ deleted: true })
      }
      const match = path.match(/^\/admin\/pair\/([^/]+)(\/approve)?$/)
      const id = yield* Schema.decodeUnknownEffect(RecordingId)(
        match?.[1],
      ).pipe(Effect.mapError(() => new RecordingError({ reason: "invalid" })))
      if (match?.[2] === "/approve" && request.method === "POST") {
        yield* devices.approve(id)
        return privateJson({ approved: true })
      }
      if (match?.[2] === undefined && request.method === "GET")
        return privateJson(yield* devices.pairingDetail(id))
      return privateJson({ error: { reason: "method_not_allowed" } }, 405)
    }
    const pairing = yield* pair(request)
    if (pairing !== undefined) return pairing
    return (
      (yield* media(request)) ??
      privateJson({ error: { reason: "not_found" } }, 404)
    )
  })
})

export const recordingRequest = Effect.fn("RecordingWorker.request")(function* (
  request: Request,
  env: RecordingWorkerEnv,
) {
  if (env.OWNER_API_TOKEN.length < 32)
    return yield* new RecordingError({ reason: "unavailable" })
  const database = Layer.succeed(D1Binding, env.DB)
  const devices = Devices.layer.pipe(
    Layer.provide(
      Layer.mergeAll(database, CredentialCryptoLive, DevicesRuntime.live),
    ),
  )
  const media = RecordingMedia.layer.pipe(
    Layer.provide(
      Layer.merge(database, Layer.succeed(RecordingBucket, env.BUCKET)),
    ),
  )
  return yield* Effect.flatMap(
    makeHandler(Redacted.make(env.OWNER_API_TOKEN)),
    (handler) => handler(request),
  ).pipe(Effect.provide(Layer.mergeAll(devices, media, CredentialCryptoLive)))
})

export default {
  fetch(request: Request, env: RecordingWorkerEnv): Promise<Response> {
    return HttpEffect.toWebHandler(
      recordingRequest(request, env).pipe(
        Effect.catchTag("RecordingError", (error) =>
          Effect.succeed(recordingFailure(error)),
        ),
        Effect.catchCause(() =>
          Effect.succeed(
            privateJson({ error: { reason: "unavailable" } }, 503),
          ),
        ),
        Effect.map(HttpServerResponse.fromWeb),
        Effect.provide(Layer.fresh(cloudflareTracing)),
        Effect.interruptible,
      ),
    )(request)
  },
}
