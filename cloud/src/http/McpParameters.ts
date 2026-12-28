import { Result, Schema } from "effect"

export const strictParameters = <S extends Schema.Codec<unknown, unknown>>(
  schema: S,
) => {
  const parse = Schema.decodeResult(schema, { onExcessProperty: "error" })
  return Schema.Record(Schema.String, Schema.Unknown)
    .check(
      Schema.makeFilter((input) => Result.isSuccess(parse(input)), {
        message: "Invalid parameters",
        toJsonSchema: () =>
          Schema.toJsonSchemaDocument(schema, { onExcessProperty: "error" })
            .schema,
      }),
    )
    .pipe(Schema.decodeTo(schema))
}
