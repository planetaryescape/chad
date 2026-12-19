import { Effect, Schema } from "effect"
import { Authentication, AuthenticationError } from "../auth/Authentication.ts"
import { credentialsFromRequest } from "../auth/Http.ts"
import { InputError, jsonInput } from "../http/Input.ts"
import { ImportInvalid } from "./Envelope.ts"
import { planImport } from "./Plan.ts"
import { GateIdentity, ImportGate } from "./Gate.ts"
import { loadReceipt } from "./Receipt.ts"
import {
  activateImport,
  ImportAuthorization,
  ImportWriteInput,
  stageImport,
} from "./Writer.ts"

const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))
export const OperatorApproval = Schema.Struct({
  decision: Schema.Literal("Approved"),
  purpose: Schema.Literals(["stage", "activate"]),
  workspaceId: Schema.NonEmptyString,
  importId: Schema.NonEmptyString,
  sourceDigest: Digest,
  planDigest: Digest,
  acknowledgesNoLiveExecution: Schema.Literal(true),
})
const PlanInput = Schema.Struct({
  text: Schema.String,
  settings: Schema.Unknown,
})
const MutationInput = Schema.Struct({
  ...ImportWriteInput.fields,
  approval: OperatorApproval,
})
const ReleaseInput = Schema.Struct({
  ...GateIdentity.fields,
  receiptId: Digest,
  approval: Schema.Struct({
    decision: Schema.Literal("Approved"),
    purpose: Schema.Literal("release"),
    ...GateIdentity.fields,
    receiptId: Digest,
    acknowledgesLiveExecution: Schema.Literal(true),
  }),
})

const response = (body: unknown, status = 200) =>
  Response.json(body, {
    status,
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  })
const failure = (error: AuthenticationError | InputError | ImportInvalid) => {
  if (error._tag === "AuthenticationError") {
    let status = 503
    if (error.reason === "forbidden") status = 403
    if (error.reason === "unauthenticated") status = 401
    return response({ error: { reason: error.reason } }, status)
  }
  if (error._tag === "InputError") {
    if (error.reason === "body_too_large")
      return response({ error: { reason: error.reason } }, 413)
    if (error.reason === "unsupported_media_type")
      return response({ error: { reason: error.reason } }, 415)
    return response({ error: { reason: error.reason } }, 400)
  }
  const details = {
    reason: error.reason,
    ...(error.unsupportedTables === undefined
      ? {}
      : { unsupportedTables: error.unsupportedTables }),
    ...(error.unclassifiedTables === undefined
      ? {}
      : { unclassifiedTables: error.unclassifiedTables }),
  }
  if (error.reason === "Authorization") return response({ error: details }, 403)
  if (error.reason === "Limit") return response({ error: details }, 413)
  if (error.reason === "Target" && error.unsupportedTables === undefined)
    return response({ error: details }, 503)
  if (
    [
      "Conflict",
      "Blocked",
      "Target",
      "Classification",
      "DestinationBusy",
    ].includes(error.reason)
  )
    return response({ error: details }, 409)
  return response({ error: details }, 400)
}

export const makeImportHandler = Effect.fnUntraced(function* (options: {
  readonly allowedOrigins: ReadonlyArray<string>
}) {
  const auth = yield* Authentication
  return (request: Request) =>
    Effect.gen(function* () {
      const path = new URL(request.url).pathname
      if (
        ![
          "/api/import/plan",
          "/api/import/stage",
          "/api/import/activate",
          "/api/import/status",
          "/api/import/release",
        ].includes(path)
      ) {
        return undefined
      }
      const credentials = yield* credentialsFromRequest(request)
      if (credentials.machineId !== undefined) {
        return yield* new AuthenticationError({ reason: "forbidden" })
      }
      const principal = yield* auth.owner(credentials)
      if (principal._tag !== "Owner")
        return yield* new AuthenticationError({ reason: "forbidden" })
      const origin = request.headers.get("origin")
      if (origin !== null && !options.allowedOrigins.includes(origin)) {
        return yield* new AuthenticationError({ reason: "forbidden" })
      }
      if (path === "/api/import/status") {
        if (request.method !== "GET")
          return response({ error: { reason: "method_not_allowed" } }, 405)
        const gate = yield* ImportGate
        const state = yield* gate.status
        const receipt =
          state === null
            ? null
            : yield* loadReceipt({
                workspaceId: state.workspaceId,
                importId: state.importId,
              })
        return response({
          gate: state,
          receipt,
          liveHandoverAuthorized: state?.phase === "Open",
        })
      }
      if (request.method !== "POST")
        return response({ error: { reason: "method_not_allowed" } }, 405)
      if (path === "/api/import/release") {
        const input = yield* jsonInput(request, ReleaseInput, 8192)
        if (
          input.workspaceId !== input.approval.workspaceId ||
          input.importId !== input.approval.importId ||
          input.sourceDigest !== input.approval.sourceDigest ||
          input.planDigest !== input.approval.planDigest ||
          input.receiptId !== input.approval.receiptId
        )
          return yield* new ImportInvalid({ reason: "Authorization" })
        const gate = yield* ImportGate
        const state = yield* gate.release(
          {
            workspaceId: input.workspaceId,
            importId: input.importId,
            sourceDigest: input.sourceDigest,
            planDigest: input.planDigest,
          },
          input.receiptId,
        )
        return response({ gate: state, liveHandoverAuthorized: true })
      }
      if (path === "/api/import/plan") {
        const input = yield* jsonInput(request, PlanInput, 8 * 1024 * 1024)
        if (new TextEncoder().encode(input.text).byteLength > 4 * 1024 * 1024) {
          return yield* new ImportInvalid({ reason: "Limit" })
        }
        const plan = yield* planImport(input.text, input.settings)
        const blockerCounts = new Map<string, number>()
        for (const blocker of plan.blockers) {
          blockerCounts.set(
            blocker.reason,
            (blockerCounts.get(blocker.reason) ?? 0) + 1,
          )
        }
        return response({
          sourceDigest: plan.sourceDigest,
          planDigest: plan.planDigest,
          workspaceId: plan.settings.workspaceId,
          importId: plan.settings.importId,
          sourceReady: plan.sourceReady,
          operational: plan.operationalTables,
          historical: plan.historicalTables,
          blockers: Array.from(blockerCounts, ([reason, count]) => ({
            reason,
            count,
          })),
          liveHandoverAuthorized: false,
        })
      }
      const input = yield* jsonInput(request, MutationInput, 8 * 1024 * 1024)
      const purpose = path === "/api/import/stage" ? "stage" : "activate"
      const authorization = ImportAuthorization.of({
        authorize: (grant) => {
          if (
            input.approval.purpose !== purpose ||
            grant.purpose !== purpose ||
            grant.workspaceId !== input.approval.workspaceId ||
            grant.importId !== input.approval.importId ||
            grant.sourceDigest !== input.approval.sourceDigest ||
            grant.planDigest !== input.approval.planDigest
          )
            return Effect.fail(new ImportInvalid({ reason: "Authorization" }))
          return Effect.void
        },
      })
      const write = {
        text: input.text,
        settings: input.settings,
        expectedPlanDigest: input.expectedPlanDigest,
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        ...(input.batchSize === undefined
          ? {}
          : { batchSize: input.batchSize }),
      }
      if (purpose === "stage") {
        const result = yield* stageImport(write).pipe(
          Effect.provideService(ImportAuthorization, authorization),
        )
        return response(result)
      }
      const result = yield* activateImport(write).pipe(
        Effect.provideService(ImportAuthorization, authorization),
      )
      return response(result)
    }).pipe(Effect.catch((error) => Effect.succeed(failure(error))))
})
