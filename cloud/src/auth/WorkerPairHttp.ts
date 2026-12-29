import { Effect, Schema } from "effect"
import { jsonInput } from "../http/Input.ts"
import { errorResponse, jsonResponse } from "../http/Routes.ts"
import { Authentication, AuthenticationError } from "./Authentication.ts"
import { credentialsFromRequest, sameOriginMutation } from "./Http.ts"
import {
  ApproveWorkerPair,
  BeginWorkerPair,
  PairCode,
  WorkerPairDecision,
  WorkerPairTarget,
  WorkerPairing,
} from "./WorkerPairing.ts"

export const makeWorkerPairHandler = Effect.fn("WorkerPairHttp.makeHandler")(
  function* (allowedOrigins: ReadonlyArray<string>) {
    const pairing = yield* WorkerPairing
    const auth = yield* Authentication
    return Effect.fn("WorkerPairHttp.handle")(
      function* (request: Request) {
        const path = new URL(request.url).pathname
        if (!path.startsWith("/api/workers/pair/")) return undefined
        if (request.method !== "POST")
          return jsonResponse({ error: { reason: "method_not_allowed" } }, 405)
        if (path === "/api/workers/pair/begin")
          return jsonResponse(
            yield* pairing.begin(
              yield* jsonInput(request, BeginWorkerPair, 4096),
            ),
          )
        const credentials = yield* credentialsFromRequest(request)
        if (path === "/api/workers/pair/status") {
          if (
            credentials.bearer === undefined ||
            credentials.machineId !== undefined ||
            credentials.clientId !== undefined
          )
            return yield* new AuthenticationError({ reason: "unauthenticated" })
          const { id } = yield* jsonInput(request, WorkerPairTarget, 1024)
          return jsonResponse(yield* pairing.collect(id, credentials.bearer))
        }
        yield* auth.dashboard(credentials)
        if (!sameOriginMutation(request, allowedOrigins))
          return yield* new AuthenticationError({ reason: "forbidden" })
        if (path === "/api/workers/pair/review") {
          const { code } = yield* jsonInput(
            request,
            Schema.Struct({ code: PairCode }),
            1024,
          )
          return jsonResponse(yield* pairing.review(code))
        }
        if (path === "/api/workers/pair/approve")
          return jsonResponse(
            yield* pairing.approve(
              yield* jsonInput(request, ApproveWorkerPair, 4096),
            ),
          )
        if (path === "/api/workers/pair/deny")
          return jsonResponse(
            yield* pairing.deny(
              yield* jsonInput(request, WorkerPairDecision, 1024),
            ),
          )
        return jsonResponse({ error: { reason: "not_found" } }, 404)
      },
      Effect.catch((error) =>
        Effect.sync(() => {
          if (error._tag === "WorkerPairError") {
            if (error.reason === "rate_limited")
              return jsonResponse({ error: { reason: error.reason } }, 429)
            if (error.reason === "unauthenticated")
              return jsonResponse({ error: { reason: error.reason } }, 401)
          }
          return errorResponse(error)
        }),
      ),
    )
  },
)
