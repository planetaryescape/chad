import { Schema } from "effect"
import * as Metadata from "./MetadataModel.ts"
export { Identifier } from "./TodoModel.ts"
import { Identifier } from "./TodoModel.ts"

const Revision = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
)
const Timestamp = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
export const State = Schema.Literals(["active", "archived"])
const content = {
  title: Schema.String.check(
    Schema.isBetweenLength(1, 300),
    Schema.isTrimmed(),
  ),
  body: Schema.String.check(Schema.isMaxLength(16000)),
  project: Schema.NullOr(Identifier),
}
const metadata = {
  id: Identifier,
  title: content.title,
  project: content.project,
  state: State,
  revision: Revision,
  createdAt: Timestamp,
  updatedAt: Timestamp,
}
export const Note = Schema.Struct({ ...metadata, body: content.body })
export type Note = typeof Note.Type
export const Summary = Schema.Struct({
  ...metadata,
  excerpt: Schema.String.check(Schema.isMaxLength(240)),
})
export const Capture = Schema.Struct({
  id: Identifier,
  ...content,
  ...Metadata.Capture.fields,
})
export type Capture = typeof Capture.Type
export const Get = Schema.Struct({ id: Identifier })
export type Get = typeof Get.Type
export const Target = Schema.Struct({
  id: Identifier,
  expectedRevision: Revision,
})
export type Target = typeof Target.Type
export const Edit = Schema.Struct({ ...Target.fields, ...content })
export type Edit = typeof Edit.Type
export const Change = Schema.TaggedUnion({
  Edit: { ...Target.fields, ...content },
  Archive: Target.fields,
  Restore: Target.fields,
})
export type Change = typeof Change.Type
export const List = Schema.Struct({
  query: Schema.optionalKey(
    Schema.String.check(Schema.isBetweenLength(1, 200), Schema.isTrimmed()),
  ),
  project: Schema.optionalKey(Identifier),
  state: Schema.optionalKey(Schema.Literals(["active", "archived", "all"])),
  after: Schema.optionalKey(Identifier),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
})
export type List = typeof List.Type
export const Page = Schema.Struct({
  notes: Schema.Array(Summary),
  next: Schema.NullOr(Identifier),
})
export type Page = typeof Page.Type
export const Snapshot = Schema.Struct({
  version: Schema.Literal(1),
  notes: Schema.Array(Note).check(Schema.isMaxLength(500)),
})
export class NoteError extends Schema.TaggedError<NoteError>()("NoteError", {
  reason: Schema.Literals([
    "invalid_input",
    "not_found",
    "conflict",
    "invalid_transition",
    "capacity",
    "storage",
    "corrupt_store",
  ]),
}) {}
export const summarize = ({
  body,
  ...metadata
}: Note): typeof Summary.Type => ({
  ...metadata,
  excerpt: body.slice(0, 240),
})
