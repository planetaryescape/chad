import { createHash, randomUUID } from "node:crypto"
import { join } from "node:path"
import { Context, Duration, Effect, FileSystem, Layer, Schema } from "effect"
import * as Lock from "../Lock.ts"
import * as P from "./Protocol.ts"

export class Machine extends Context.Service<
  Machine,
  {
    readonly identity: P.MachineIdentity
    readonly previousIncarnationId: string | null
    readonly predecessor: "LockAcquired" | "Unknown"
  }
>()("chad/executor/Machine") {}

const Marker = Schema.Struct({
  machineId: P.Id,
  incarnationId: P.Id,
})
const MarkerJson = Schema.fromJsonString(Marker)

export const layer = (options: {
  readonly directory: string
  readonly machineId: string
  readonly incarnationId?: string
}) =>
  Layer.effect(
    Machine,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const machineId = yield* Schema.decodeEffect(P.Id)(
        options.machineId,
      ).pipe(
        Effect.mapError(
          () =>
            new P.CloudError({
              operation: "machine",
              reason: "InvalidInput",
            }),
        ),
      )
      const directory = join(
        options.directory,
        createHash("sha256").update(machineId).digest("hex"),
      )
      yield* fs.makeDirectory(directory, { recursive: true })
      yield* Effect.acquireRelease(
        Effect.try({
          try: () => Lock.take(join(directory, "lock.sqlite"), Duration.zero),
          catch: () =>
            new P.CloudError({
              operation: "lock",
              reason: "RecoveryState",
            }),
        }).pipe(
          Effect.filterOrFail(
            (release): release is () => void => release !== undefined,
            () =>
              new P.CloudError({
                operation: "lock",
                reason: "LockHeld",
              }),
          ),
        ),
        (release) => Effect.sync(release),
      )
      const path = join(directory, "incarnation.json")
      const previous = (yield* fs.exists(path))
        ? yield* fs
            .readFileString(path)
            .pipe(Effect.flatMap(Schema.decodeUnknownEffect(MarkerJson)))
        : undefined
      if (previous !== undefined && previous.machineId !== machineId) {
        return yield* new P.CloudError({
          operation: "recovery",
          reason: "RecoveryState",
        })
      }
      const incarnationId =
        options.incarnationId ?? (yield* Effect.sync(randomUUID))
      const identity = yield* Schema.decodeEffect(P.MachineIdentity)({
        machineId,
        incarnationId,
      })
      if (previous?.incarnationId === identity.incarnationId) {
        return yield* new P.CloudError({
          operation: "incarnation",
          reason: "RecoveryState",
        })
      }
      const text = yield* Schema.encodeEffect(MarkerJson)(identity)
      const temporary = join(directory, "incarnation.next")
      yield* fs.writeFileString(temporary, text, { mode: 0o600 })
      yield* fs.rename(temporary, path)
      return Machine.of({
        identity,
        previousIncarnationId: previous?.incarnationId ?? null,
        predecessor: previous === undefined ? "Unknown" : "LockAcquired",
      })
    }).pipe(
      Effect.mapError((error) =>
        error._tag === "CloudExecutorError"
          ? error
          : new P.CloudError({
              operation: "machine",
              reason: "RecoveryState",
            }),
      ),
    ),
  )
