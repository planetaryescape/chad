import { Context, Effect, Layer, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import {
  ConnectorScope,
  Machine,
  MachinePage,
  PairDetail,
  WorkersError,
} from "./domain.ts"

const ListInput = Schema.Struct({
  after: Schema.NullOr(Schema.String),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
})
const PairCode = Schema.String.check(Schema.isPattern(/^[0-9A-F]{8}$/))
const PairDecision = Schema.Struct({
  id: Schema.String,
  expectedRevision: Schema.Natural,
})
const Approval = Schema.Struct({
  ...PairDecision.fields,
  capabilities: Schema.Array(Schema.String),
  connector: Schema.optionalKey(ConnectorScope),
})
const Drain = Schema.Struct({
  machineId: Schema.String,
  expectedRevision: Schema.Natural,
  draining: Schema.Boolean,
})

/** Browser API boundary; no cloud package or credential dependency. */
export class Workers extends Context.Service<
  Workers,
  {
    readonly list: (
      input: typeof ListInput.Type,
    ) => Effect.Effect<typeof MachinePage.Type, WorkersError>
    readonly review: (code: string) => Effect.Effect<PairDetail, WorkersError>
    readonly approve: (
      input: typeof Approval.Type,
    ) => Effect.Effect<PairDetail, WorkersError>
    readonly deny: (
      input: typeof PairDecision.Type,
    ) => Effect.Effect<PairDetail, WorkersError>
    readonly drain: (
      input: typeof Drain.Type,
    ) => Effect.Effect<Machine, WorkersError>
    readonly revoke: (machineId: string) => Effect.Effect<null, WorkersError>
  }
>()("chad-ui/Workers") {
  static readonly layer = Layer.effect(
    Workers,
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient
      const post = Effect.fnUntraced(
        function* <S extends Schema.Constraint>(
          path: string,
          body: unknown,
          schema: S,
        ) {
          const response = yield* client
            .execute(
              HttpClientRequest.post(path).pipe(
                HttpClientRequest.setHeader("accept", "application/json"),
                HttpClientRequest.bodyJsonUnsafe(body),
              ),
            )
            .pipe(
              Effect.mapError(() => new WorkersError({ reason: "transport" })),
            )
          return yield* HttpClientResponse.matchStatus({
            "2xx": (response) =>
              HttpClientResponse.schemaBodyJson(schema)(response).pipe(
                Effect.mapError(
                  () => new WorkersError({ reason: "invalid_response" }),
                ),
              ),
            401: () =>
              Effect.fail(new WorkersError({ reason: "unauthorized" })),
            403: () =>
              Effect.fail(new WorkersError({ reason: "unauthorized" })),
            409: () => Effect.fail(new WorkersError({ reason: "conflict" })),
            404: () => Effect.fail(new WorkersError({ reason: "expired" })),
            410: () => Effect.fail(new WorkersError({ reason: "expired" })),
            400: () => Effect.fail(new WorkersError({ reason: "invalid" })),
            422: () => Effect.fail(new WorkersError({ reason: "invalid" })),
            orElse: () =>
              Effect.fail(new WorkersError({ reason: "unavailable" })),
          })(response)
        },
        Effect.timeout("15 seconds"),
        Effect.mapError((error) =>
          error instanceof WorkersError
            ? error
            : new WorkersError({ reason: "timeout" }),
        ),
      )
      return Workers.of({
        list: (input) => post("/api/machines/list", input, MachinePage),
        review: (code) =>
          Schema.decodeUnknownEffect(PairCode)(code).pipe(
            Effect.mapError(() => new WorkersError({ reason: "invalid" })),
            Effect.flatMap((code) =>
              post("/api/workers/pair/review", { code }, PairDetail),
            ),
          ),
        approve: (input) =>
          post("/api/workers/pair/approve", input, PairDetail),
        deny: (input) => post("/api/workers/pair/deny", input, PairDetail),
        drain: (input) => post("/api/machines/set-draining", input, Machine),
        revoke: (machineId) =>
          post("/api/machines/revoke", { machineId }, Schema.Null),
      })
    }),
  )
}
