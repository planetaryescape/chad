import { Effect, Schema } from "effect"
import * as Metadata from "./MetadataModel.ts"

export const Identifier = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/),
)
const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const Timestamp = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
export const OpenStatus = Schema.Literals(["todo", "in_progress", "waiting"])
export const Status = Schema.Literals([
  "todo",
  "in_progress",
  "waiting",
  "done",
  "cancelled",
])
export const Repeat = Schema.Literals(["daily", "weekly", "monthly"])
const schedule = {
  due: Schema.optionalKey(Schema.NullOr(Timestamp)),
  repeat: Schema.optionalKey(Schema.NullOr(Repeat)),
}
export const Source = Schema.Struct({
  kind: Identifier,
  externalId: Schema.String.check(Schema.isBetweenLength(1, 512)),
  uri: Schema.NullOr(Schema.String.check(Schema.isMaxLength(2048))),
  excerpt: Schema.String.check(Schema.isMaxLength(2000)),
  attachmentIds: Schema.Array(Identifier).check(Schema.isMaxLength(20)),
})
const content = {
  title: Schema.String.check(
    Schema.isBetweenLength(1, 300),
    Schema.isTrimmed(),
  ),
  description: Schema.String.check(Schema.isMaxLength(16000)),
  project: Schema.NullOr(Identifier),
  priority: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
}
export const Todo = Schema.Struct({
  id: Identifier,
  ...content,
  due: Schema.NullOr(Timestamp).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  repeat: Schema.NullOr(Repeat).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  status: Status,
  revision: Revision,
  createdAt: Timestamp,
  updatedAt: Timestamp,
  sources: Schema.Array(Source).check(Schema.isMaxLength(10)),
})
export type Todo = typeof Todo.Type
export const Capture = Schema.Struct({
  id: Identifier,
  ...content,
  ...schedule,
  sources: Schema.optionalKey(Todo.fields.sources),
  ...Metadata.Capture.fields,
})
export type Capture = typeof Capture.Type
const target = { id: Identifier, expectedRevision: Revision }
export const Target = Schema.Struct(target)
export type Target = typeof Target.Type
export const Edit = Schema.Struct({ ...target, ...content, ...schedule })
export type Edit = typeof Edit.Type
export const SetStatus = Schema.Struct({ ...target, status: OpenStatus })
export type SetStatus = typeof SetStatus.Type
export const Change = Schema.TaggedUnion({
  Edit: { ...target, ...content, ...schedule },
  SetStatus: { ...target, status: OpenStatus },
  Complete: target,
  Cancel: target,
  Reopen: target,
})
export type Change = typeof Change.Type
export const Triage = Schema.Struct({
  changes: Schema.Array(Change).check(Schema.isBetweenLength(1, 100)),
})
export type Triage = typeof Triage.Type
export const ListState = Schema.Literals(["open", "closed", "all"])
export const List = Schema.Struct({
  query: Schema.optionalKey(
    Schema.String.check(Schema.isBetweenLength(1, 200), Schema.isTrimmed()),
  ),
  status: Schema.optionalKey(Status),
  state: Schema.optionalKey(ListState),
  project: Schema.optionalKey(Identifier),
  after: Schema.optionalKey(Identifier),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
})
export type List = typeof List.Type
export const Page = Schema.Struct({
  tasks: Schema.Array(Todo),
  next: Schema.NullOr(Identifier),
})
export type Page = typeof Page.Type
export const Snapshot = Schema.Struct({
  version: Schema.Literal(1),
  tasks: Schema.Array(Todo).check(Schema.isMaxLength(500)),
})
export class TodoError extends Schema.TaggedError<TodoError>()("TodoError", {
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
