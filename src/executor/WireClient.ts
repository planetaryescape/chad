import { ByteSize, Context, Effect, Layer, Redacted, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpIncomingMessage } from "effect/http"
import type { Config } from "./Config.ts"
import { CloudError } from "./Protocol.ts"
import * as W from "./Wire.ts"
import * as RequestTiming from "./RequestTiming.ts"

export class WireClient extends Context.Service<
  WireClient,
  {
    readonly connect: (
      input: typeof W.Connect.Type,
    ) => Effect.Effect<typeof W.Connected.Type, CloudError>
    readonly heartbeat: (
      input: typeof W.Identity.Type,
    ) => Effect.Effect<typeof W.Machine.Type, CloudError>
    readonly work: (
      input: typeof W.WorkInput.Type,
    ) => Effect.Effect<typeof W.Work.Type, CloudError>
    readonly claim: (
      input: typeof W.Claim.Type,
    ) => Effect.Effect<typeof W.Claimed.Type, CloudError>
    readonly checkpoint: (
      input: typeof W.Checkpoint.Type,
    ) => Effect.Effect<typeof W.Checkpointed.Type, CloudError>
    readonly complete: (
      input: typeof W.Complete.Type,
    ) => Effect.Effect<typeof W.Completed.Type, CloudError>
    readonly reconcile: (
      input: typeof W.Reconcile.Type,
    ) => Effect.Effect<typeof W.Reconciled.Type, CloudError>
    readonly interrupt: (
      input: typeof W.Interrupt.Type,
    ) => Effect.Effect<typeof W.Attempt.Type, CloudError>
    readonly controls: (
      input: typeof W.ControlsInput.Type,
    ) => Effect.Effect<typeof W.Controls.Type, CloudError>
    readonly acknowledge: (
      input: typeof W.Acknowledge.Type,
    ) => Effect.Effect<void, CloudError>
    readonly snapshot: (
      input: typeof W.SnapshotInput.Type,
    ) => Effect.Effect<typeof W.SnapshotResult.Type, CloudError>
    readonly attempts: (
      input: typeof W.AttemptsInput.Type,
    ) => Effect.Effect<typeof W.Attempts.Type, CloudError>
    readonly reportCapabilities: (
      input: typeof W.ReportCapabilities.Type,
    ) => Effect.Effect<typeof W.Machine.Type, CloudError>
    readonly resetList: (
      input: typeof W.ResetListInput.Type,
    ) => Effect.Effect<typeof W.ResetList.Type, CloudError>
    readonly resetPeek: (
      input: typeof W.ResetInput.Type,
    ) => Effect.Effect<typeof W.ResetPeek.Type, CloudError>
    readonly resetClaim: (
      input: typeof W.ResetInput.Type,
    ) => Effect.Effect<typeof W.ResetClaimed.Type, CloudError>
  }
>()("chad/executor/WireClient") {}

export const layer = (config: Config) =>
  Layer.effect(
    WireClient,
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient
      const request = Effect.fnUntraced(
        function* <A>(
          path: string,
          schema: Schema.Codec<A>,
          body?: Schema.Json,
          query?: Record<string, string>,
        ) {
          let req =
            body === undefined
              ? HttpClientRequest.get(config.url + path)
              : HttpClientRequest.post(config.url + path).pipe(
                  HttpClientRequest.bodyJsonUnsafe(body),
                )
          req = req.pipe(
            HttpClientRequest.bearerToken(Redacted.value(config.token)),
            HttpClientRequest.acceptJson,
            HttpClientRequest.setHeader("x-chad-protocol-version", "1"),
            HttpClientRequest.setHeader("x-chad-machine-id", config.machineId),
          )
          if (query !== undefined)
            req = HttpClientRequest.setUrlParams(req, query)
          const response = yield* http
            .execute(req)
            .pipe(
              Effect.mapError(
                () => new CloudError({ operation: path, reason: "Transport" }),
              ),
            )
          if (response.status < 200 || response.status >= 300) {
            const failure = yield* response.json.pipe(
              Effect.flatMap(
                Schema.decodeUnknownEffect(
                  Schema.Struct({
                    error: Schema.Struct({
                      reason: CloudError.fields.remoteReason,
                    }),
                  }),
                ),
              ),
              Effect.orElseSucceed(() => ({ error: { reason: undefined } })),
            )
            return yield* new CloudError({
              operation: path,
              reason: "Rejected",
              status: response.status,
              ...(failure.error.reason === undefined
                ? {}
                : { remoteReason: failure.error.reason }),
            })
          }
          return yield* response.json.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(schema)),
            Effect.mapError(
              () =>
                new CloudError({ operation: path, reason: "InvalidResponse" }),
            ),
          )
        },
        Effect.timeoutOrElse({
          duration: "15 seconds",
          orElse: () =>
            new CloudError({ operation: "request", reason: "Transport" }),
        }),
        Effect.provideService(
          HttpIncomingMessage.MaxBodySize,
          ByteSize.mebibytes(2),
        ),
      )
      const post = <I extends Schema.Json, A>(
        path: string,
        inputSchema: Schema.Codec<I>,
        outputSchema: Schema.Codec<A>,
      ) =>
        Effect.fnUntraced(function* (input: I) {
          const body = yield* Schema.decodeUnknownEffect(inputSchema)(
            input,
          ).pipe(
            Effect.mapError(
              () => new CloudError({ operation: path, reason: "InvalidInput" }),
            ),
          )
          return yield* RequestTiming.measure(
            path,
            request(path, outputSchema, body),
          )
        })
      return WireClient.of({
        resetList: post(
          "/api/execution/resets/list",
          W.ResetListInput,
          W.ResetList,
        ),
        resetPeek: post(
          "/api/execution/resets/peek",
          W.ResetInput,
          W.ResetPeek,
        ),
        resetClaim: post(
          "/api/execution/resets/claim",
          W.ResetInput,
          W.ResetClaimed,
        ),
        connect: post("/api/machines/connect", W.Connect, W.Connected),
        heartbeat: post("/api/machines/heartbeat", W.Identity, W.Machine),
        work: post("/api/execution/work", W.WorkInput, W.Work),
        claim: post("/api/execution/claim", W.Claim, W.Claimed),
        checkpoint: post(
          "/api/execution/checkpoint",
          W.Checkpoint,
          W.Checkpointed,
        ),
        complete: post("/api/execution/complete", W.Complete, W.Completed),
        reconcile: post("/api/execution/reconcile", W.Reconcile, W.Reconciled),
        interrupt: post("/api/execution/interrupt", W.Interrupt, W.Attempt),
        controls: post("/api/execution/controls", W.ControlsInput, W.Controls),
        acknowledge: (input) =>
          post(
            "/api/execution/acknowledge-control",
            W.Acknowledge,
            Schema.Unknown,
          )(input).pipe(Effect.asVoid),
        snapshot: post(
          "/api/execution/snapshot",
          W.SnapshotInput,
          W.SnapshotResult,
        ),
        attempts: post("/api/execution/attempts", W.AttemptsInput, W.Attempts),
        reportCapabilities: post(
          "/api/machines/capabilities",
          W.ReportCapabilities,
          W.Machine,
        ),
      })
    }),
  )
