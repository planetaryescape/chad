import { Effect, Layer, Redacted, Schema } from "effect"
import { Machines } from "../execution/Services.ts"
import { MachineId } from "../execution/Protocol.ts"
import { AuthenticationError, MachineCredentials } from "./Authentication.ts"

export const MachineCredentialsLive = Layer.effect(
  MachineCredentials,
  Effect.gen(function* () {
    const machines = yield* Machines
    return MachineCredentials.of({
      find: Effect.fn("MachineCredentials.find")(function* (candidate) {
        const machineId = yield* Schema.decodeUnknownEffect(MachineId)(
          candidate,
        ).pipe(
          Effect.mapError(
            () => new AuthenticationError({ reason: "unauthenticated" }),
          ),
        )
        return yield* machines.credentialVerifier(machineId).pipe(
          Effect.map((credential) => ({
            hash: Redacted.value(credential.credentialHash),
            revoked: credential.revoked,
          })),
          Effect.catchTag("ExecutionError", (error) => {
            if (error.reason === "NotFound") return Effect.succeed(undefined)
            return Effect.fail(
              new AuthenticationError({ reason: "unauthenticated" }),
            )
          }),
          Effect.catchTag("ExecutionStorageError", () =>
            Effect.fail(new AuthenticationError({ reason: "unavailable" })),
          ),
        )
      }),
    })
  }),
)
