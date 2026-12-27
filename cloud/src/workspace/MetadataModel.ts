import { Schema } from "effect"
const Identifier = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/),
)

export const AuthoredBy = Schema.Literals(["human", "agent", "unknown"])
export const Handoff = Schema.Literals([
  "none",
  "needs_human",
  "ready_for_human",
  "ready_for_agent",
])
export const Kind = Schema.Literals(["task", "note"])
export const Capture = Schema.Struct({
  authoredBy: Schema.optionalKey(AuthoredBy),
  handoff: Schema.optionalKey(Handoff),
})
export const Target = Schema.Struct({ kind: Kind, id: Identifier })
export const SetHandoff = Schema.Struct({
  ...Target.fields,
  expectedRevision: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  ),
  handoff: Handoff,
})
export const Entry = Schema.Struct({
  ...Target.fields,
  revision: SetHandoff.fields.expectedRevision,
  authoredBy: AuthoredBy,
  handoff: Handoff,
})
export const List = Schema.Struct({
  kind: Kind,
  authoredBy: Schema.optionalKey(AuthoredBy),
  handoff: Schema.optionalKey(Handoff),
  after: Schema.optionalKey(Identifier),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
})
export const Page = Schema.Struct({
  entries: Schema.Array(Entry),
  next: Schema.NullOr(Identifier),
})
export interface Entry extends Schema.Schema.Type<typeof Entry> {}
export interface List extends Schema.Schema.Type<typeof List> {}
export interface Target extends Schema.Schema.Type<typeof Target> {}
export interface SetHandoff extends Schema.Schema.Type<typeof SetHandoff> {}
export interface Capture extends Schema.Schema.Type<typeof Capture> {}
export class MetadataError extends Schema.TaggedError<MetadataError>()(
  "MetadataError",
  {
    reason: Schema.Literals([
      "invalid_input",
      "not_found",
      "conflict",
      "capacity",
      "storage",
      "corrupt_store",
    ]),
  },
) {}
