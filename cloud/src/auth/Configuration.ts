import { Effect, Redacted, Schema } from "effect"
import { AuthenticationError } from "./Authentication.ts"

export const Origin = Schema.String.check(
  Schema.makeFilter((value) => {
    try {
      const url = new URL(value)
      return (
        url.protocol === "https:" &&
        url.origin === value &&
        url.username === "" &&
        url.password === ""
      )
    } catch {
      return false
    }
  }),
)

const Configuration = Schema.Struct({
  ownerToken: Schema.String.check(Schema.isMinLength(32)),
  dashboardOrigin: Origin,
  accessIssuer: Schema.optional(Origin),
  accessAudience: Schema.optional(Schema.NonEmptyString),
  accessOwnerSubject: Schema.optional(Schema.NonEmptyString),
})

export const parseConfiguration = Effect.fn("CloudConfiguration.parse")(
  function* (input: unknown) {
    const configuration = yield* Schema.decodeUnknownEffect(Configuration)(
      input,
    ).pipe(
      Effect.mapError(
        () => new AuthenticationError({ reason: "invalid_configuration" }),
      ),
    )
    const configuredAccess = [
      configuration.accessIssuer,
      configuration.accessAudience,
      configuration.accessOwnerSubject,
    ].filter((value) => value !== undefined).length
    if (configuredAccess !== 0 && configuredAccess !== 3) {
      return yield* new AuthenticationError({
        reason: "invalid_configuration",
      })
    }
    const authentication = {
      ownerToken: Redacted.make(configuration.ownerToken),
      ...(configuration.accessOwnerSubject === undefined
        ? {}
        : { accessOwnerSubject: configuration.accessOwnerSubject }),
    }
    const access =
      configuration.accessIssuer !== undefined &&
      configuration.accessAudience !== undefined
        ? {
            issuer: configuration.accessIssuer,
            audience: configuration.accessAudience,
          }
        : undefined
    return {
      authentication,
      access,
      allowedOrigins: [configuration.dashboardOrigin],
    }
  },
)
