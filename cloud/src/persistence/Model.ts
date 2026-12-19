import { Effect, Schema } from "effect"

export const Identifier = Schema.NonEmptyString.check(Schema.isMaxLength(256))
export const Revision = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER - 1 }),
)
export const StoredRevision = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
)
export const PageSize = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 50 }),
)
export const Scope = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("Workspace"), workspaceId: Identifier }),
  Schema.Struct({
    _tag: Schema.Literal("Machine"),
    workspaceId: Identifier,
    machineId: Identifier,
  }),
])
export type Scope = Schema.Schema.Type<typeof Scope>

export const Payload = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("Json"), content: Schema.Json }),
  Schema.Struct({
    _tag: Schema.Literal("Bytes"),
    base64: Schema.String.check(
      Schema.isPattern(
        /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/,
      ),
    ),
  }),
])
export type Payload = Schema.Schema.Type<typeof Payload>

export const MaxPluginValueBytes = 8 * 1024 * 1024
export const PluginChunkBytes = 16 * 1024
export const InlinePluginValueBytes = 32 * 1024

export const encodePluginValue = Effect.fn("Persistence.encodePluginValue")(
  function* (value: unknown) {
    const payload = yield* decode(Schema.NullOr(Payload), value)
    const text = JSON.stringify(payload)
    if (new TextEncoder().encode(text).length > MaxPluginValueBytes)
      return yield* new PersistenceError({ reason: "invalid_input" })
    return text
  },
)

export const Provenance = Schema.Struct({
  sourceStore: Identifier,
  sourceKey: Schema.String.check(Schema.isMaxLength(1024)),
  sourceVersion: Identifier,
  importId: Schema.NullOr(Identifier),
})
export interface Provenance extends Schema.Schema.Type<typeof Provenance> {}

export class PersistenceError extends Schema.TaggedError<PersistenceError>()(
  "PersistenceError",
  {
    reason: Schema.Literals([
      "invalid_input",
      "corrupt_store",
      "storage",
      "conflict",
      "forbidden",
      "not_found",
    ]),
  },
) {}

export const decode = <A>(
  schema: Schema.ConstraintDecoder<A>,
  value: unknown,
  reason: "invalid_input" | "corrupt_store" = "invalid_input",
) =>
  Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(value).pipe(
    Effect.mapError(() => new PersistenceError({ reason })),
  )

export const readJson = <A>(
  schema: Schema.ConstraintDecoder<A>,
  value: string,
) => {
  if (new TextEncoder().encode(value).length > 65536)
    return Effect.fail(new PersistenceError({ reason: "corrupt_store" }))
  return decode(Schema.fromJsonString(schema), value, "corrupt_store")
}

export const encode = Effect.fn("Persistence.encode")(function* (
  value: unknown,
) {
  const json = yield* decode(Schema.Json, value)
  const text = JSON.stringify(json)
  if (new TextEncoder().encode(text).length > 65536)
    return yield* new PersistenceError({ reason: "invalid_input" })
  return text
})

export const query = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: () => new PersistenceError({ reason: "storage" }),
  })

export const page = <A>(
  rows: ReadonlyArray<A>,
  limit: number,
  cursor: (row: A) => string,
) => {
  const items = rows.slice(0, limit)
  const last = items.at(-1)
  return {
    items,
    next: rows.length > limit && last !== undefined ? cursor(last) : null,
  }
}
