import * as Cluster from "@alchemy.run/effect-cluster/Entity"
import { Effect, Option } from "effect"
import { Entity } from "effect/cluster"
import { ExecutionError } from "../execution/Errors.ts"
import * as P from "../execution/Protocol.ts"
import { Sessions } from "../execution/Services.ts"
import { Session } from "./SessionProtocol.ts"
import { Admission } from "../connections/Admission.ts"
import { SecretContinuation } from "../connections/Commands.ts"

export class SessionEntity extends Cluster.Entity<SessionEntity>()(Session) {}

export const handlers = Effect.gen(function* () {
  const available = yield* Effect.serviceOption(Sessions)
  if (Option.isNone(available)) {
    return yield* Effect.die(new Error("CloudSession requires Sessions"))
  }
  const sessions = available.value
  const admission = yield* Effect.serviceOption(Admission)
  if (Option.isNone(admission)) {
    return yield* Effect.die(new Error("CloudSession requires Admission"))
  }
  const intake = admission.value
  const continuation = yield* Effect.serviceOption(SecretContinuation)
  const address = yield* Entity.CurrentAddress
  const own = (sessionId: P.SessionId) =>
    sessionId === String(address.entityId)
      ? Effect.void
      : Effect.fail(new ExecutionError({ reason: "InvalidInput" }))

  return Session.of({
    continueSecret: ({ payload }) =>
      Effect.gen(function* () {
        yield* own(payload.sessionId)
        if (Option.isNone(continuation))
          return yield* Effect.die(
            new Error("CloudSession requires SecretContinuation"),
          )
        return yield* continuation.value
          .admit(payload)
          .pipe(
            Effect.catchTag("ExecutionStorageError", (error) =>
              Effect.die(error),
            ),
          )
      }),
    receive: ({ payload }) =>
      own(payload.sessionId).pipe(
        Effect.andThen(intake.receive(payload)),
        Effect.catchTag("ExecutionStorageError", (error) => Effect.die(error)),
      ),
    admit: ({ payload }) =>
      own(payload.sessionId).pipe(
        Effect.andThen(sessions.admit(payload)),
        Effect.catchTag("ExecutionStorageError", (error) => Effect.die(error)),
      ),
    control: ({ payload }) =>
      own(payload.sessionId).pipe(
        Effect.andThen(sessions.control(payload)),
        Effect.catchTag("ExecutionStorageError", (error) => Effect.die(error)),
      ),
    reset: ({ payload }) =>
      own(payload.sessionId).pipe(
        Effect.andThen(sessions.reset(payload)),
        Effect.catchTag("ExecutionStorageError", (error) => Effect.die(error)),
      ),
    reassign: ({ payload }) =>
      own(payload.sessionId).pipe(Effect.andThen(sessions.reassign(payload))),
  })
})
