import { Clock, Context, Effect, Layer, Schema } from "effect"
import * as Messages from "../Messages.ts"
import { Machine } from "./Machine.ts"
import * as P from "./Protocol.ts"
import type * as W from "./Wire.ts"
import { WireClient } from "./WireClient.ts"
import * as HistoryCodec from "./HistoryCodec.ts"
import * as Operation from "./Operation.ts"

export class CloudState extends Context.Service<
  CloudState,
  {
    readonly reconcile: (
      input: P.Reconcile,
    ) => Effect.Effect<P.Reconciled, P.CloudError>
    readonly restore: (
      execution: W.Execution,
      request: W.Request,
    ) => Effect.Effect<P.Snapshot, P.CloudError>
  }
>()("chad/executor/CloudState") {}

export const layer = Layer.effect(
  CloudState,
  Effect.gen(function* () {
    const client = yield* WireClient
    const machine = yield* Machine
    const hydrate = Effect.fn("CloudExecutor.CloudState.hydrate")(function* (
      execution: W.Execution,
    ) {
      const history: Array<Schema.Json> = []
      const started = yield* Clock.currentTimeNanos
      let after: number | null = null
      let expectedRevision: number | null = null
      let bytes = 0
      for (let pages = 0; pages < 1024; pages++) {
        const page: typeof W.SnapshotResult.Type = yield* client.snapshot({
          execution,
          after,
          expectedRevision,
          limit: 100,
        })
        bytes += new TextEncoder().encode(JSON.stringify(page.history)).length
        if (
          bytes > 256 * 1024 * 1024 ||
          (expectedRevision !== null && page.revision !== expectedRevision) ||
          (page.next !== null &&
            ((after !== null && page.next <= after) ||
              page.history.length === 0))
        ) {
          return yield* new P.CloudError({
            operation: "snapshot",
            reason: "InvalidResponse",
          })
        }
        history.push(...page.history)
        if (page.next === null) {
          const decoded = yield* Effect.tryPromise({
            try: () => HistoryCodec.decode(history),
            catch: () =>
              new P.CloudError({
                operation: "snapshot",
                reason: "InvalidResponse",
              }),
          })
          if (!decoded.ok) {
            return yield* new P.CloudError({
              operation: "snapshot",
              reason: "InvalidResponse",
            })
          }
          const reconstructed = yield* Schema.decodeUnknownEffect(
            Schema.Array(Schema.Json),
          )(decoded.value).pipe(
            Effect.mapError(
              () =>
                new P.CloudError({
                  operation: "snapshot",
                  reason: "InvalidResponse",
                }),
            ),
          )
          const ended = yield* Clock.currentTimeNanos
          yield* Effect.logInfo(Messages.cloudHistoryTiming, {
            pages: pages + 1,
            records: history.length,
            bytes,
            durationMs: Number(ended - started) / 1_000_000,
          })
          return {
            history: reconstructed,
            environment: page.environment,
            system: page.system,
            prompt: page.prompt,
            promptHeld: page.promptHeld,
            resumed: page.resumed,
            usage: page.usage,
            committedThrough: page.committedThrough,
            ...(page.startedAt === undefined
              ? {}
              : { startedAt: page.startedAt }),
            ...(page.reset === undefined ? {} : { reset: page.reset }),
            ...(page.metadata === undefined ? {} : { metadata: page.metadata }),
            ...(page.threadId === undefined ? {} : { threadId: page.threadId }),
            ...(page.payload === undefined ? {} : { payload: page.payload }),
            ...(page.nativeState === undefined
              ? {}
              : { nativeState: page.nativeState }),
          } satisfies P.Snapshot
        }
        after = page.next
        expectedRevision = page.revision
      }
      return yield* new P.CloudError({
        operation: "snapshot",
        reason: "InvalidResponse",
      })
    })
    const restore = Effect.fnUntraced(function* (
      execution: W.Execution,
      request?: W.Request,
    ) {
      if (
        request !== undefined &&
        (request.sessionId !== execution.sessionId ||
          request.requestKey !== execution.requestKey ||
          request.turnId !== execution.turnId)
      ) {
        return yield* new P.CloudError({
          operation: "snapshot",
          reason: "WrongExecution",
        })
      }
      const snapshot = yield* hydrate(execution).pipe(
        Effect.retry({
          times: 2,
          while: (error) => error.remoteReason === "RevisionConflict",
        }),
      )
      const payload = snapshot.payload ?? request?.payload
      const metadata =
        snapshot.metadata ??
        (request?.payload._tag === "Message"
          ? request.payload.metadata
          : undefined)
      return {
        ...snapshot,
        ...(payload === undefined ? {} : { payload }),
        ...(metadata === undefined ? {} : { metadata }),
      }
    })
    return CloudState.of({
      restore,
      reconcile: Effect.fn("CloudExecutor.CloudState.reconcile")(function* (
        input: P.Reconcile,
      ) {
        if (
          input.machine.machineId !== machine.identity.machineId ||
          input.machine.incarnationId !== machine.identity.incarnationId
        ) {
          return yield* new P.CloudError({
            operation: "recovery",
            reason: "WrongExecution",
          })
        }
        const page = yield* client.attempts({
          incarnationId: machine.identity.incarnationId,
          after: null,
          limit: 20,
        })
        const unresolved = page.attempts.filter(
          (attempt) =>
            attempt.state === "Running" || attempt.state === "Interrupted",
        )
        if (
          page.next !== null ||
          unresolved.some(
            (attempt) =>
              machine.predecessor !== "LockAcquired" ||
              machine.previousIncarnationId !==
                attempt.execution.machine.incarnationId ||
              attempt.execution.machine.machineId !==
                machine.identity.machineId,
          )
        ) {
          return {
            _tag: "Unresolved",
            executions: unresolved.map((attempt) => attempt.execution),
          } satisfies P.Reconciled
        }
        const recovered: Array<P.Recovered> = []
        for (const attempt of unresolved) {
          const reconciled = yield* client.reconcile({
            execution: attempt.execution,
            incarnationId: machine.identity.incarnationId,
            operationId: Operation.id(
              "reconcile",
              machine.identity.incarnationId,
              attempt.execution.attemptId,
            ),
            authorization: {
              _tag: "PredecessorStopped",
              evidence:
                "Exclusive machine lock acquired for recorded predecessor",
            },
            note: Messages.restartNote(),
          })
          if (reconciled._tag === "Stopped") continue
          recovered.push({
            execution: reconciled.execution,
            snapshot: yield* restore(reconciled.execution),
          })
        }
        return { _tag: "Ready", recovered } satisfies P.Reconciled
      }),
    })
  }),
)
