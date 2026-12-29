import { Action, Source } from "@yielded/sync"
import * as Schema from "effect/Schema"

// The phone's copy of cloud/src/sync/Contract.ts and the task and note models
// it uses. mobile/ and cloud/ are separate installs, so they cannot share the
// file; change both together and bump schemaVersion when the wire changes.

export const Identifier = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/),
)
const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const Timestamp = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Title = Schema.String.check(
  Schema.isBetweenLength(1, 300),
  Schema.isTrimmed(),
)
export const Repeat = Schema.Literals(["daily", "weekly", "monthly"])
export const Status = Schema.Literals([
  "todo",
  "in_progress",
  "waiting",
  "done",
  "cancelled",
])
const OpenStatus = Schema.Literals(["todo", "in_progress", "waiting"])
const TaskSource = Schema.Struct({
  kind: Identifier,
  externalId: Schema.String.check(Schema.isBetweenLength(1, 512)),
  uri: Schema.NullOr(Schema.String.check(Schema.isMaxLength(2048))),
  excerpt: Schema.String.check(Schema.isMaxLength(2000)),
  attachmentIds: Schema.Array(Identifier).check(Schema.isMaxLength(20)),
})
const taskContent = {
  title: Title,
  description: Schema.String.check(Schema.isMaxLength(16000)),
  project: Schema.NullOr(Identifier),
  priority: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
}
const schedule = {
  due: Schema.optionalKey(Schema.NullOr(Timestamp)),
  repeat: Schema.optionalKey(Schema.NullOr(Repeat)),
}
export const Task = Schema.Struct({
  id: Identifier,
  ...taskContent,
  due: Schema.NullOr(Timestamp),
  repeat: Schema.NullOr(Repeat),
  status: Status,
  revision: Revision,
  createdAt: Timestamp,
  updatedAt: Timestamp,
  sources: Schema.Array(TaskSource).check(Schema.isMaxLength(10)),
})
export type Task = typeof Task.Type
const target = { id: Identifier, expectedRevision: Revision }
export const TaskChange = Schema.TaggedUnion({
  Edit: { ...target, ...taskContent, ...schedule },
  SetStatus: { ...target, status: OpenStatus },
  Complete: target,
  Cancel: target,
  Reopen: target,
})
export type TaskChange = typeof TaskChange.Type
const failure = {
  reason: Schema.Literals([
    "invalid_input",
    "not_found",
    "conflict",
    "invalid_transition",
    "capacity",
    "storage",
    "corrupt_store",
  ]),
}
export class TodoError extends Schema.TaggedError<TodoError>()(
  "TodoError",
  failure,
) {}

const noteContent = {
  title: Title,
  body: Schema.String.check(Schema.isMaxLength(16000)),
  project: Schema.NullOr(Identifier),
}
export const Note = Schema.Struct({
  id: Identifier,
  title: Title,
  project: noteContent.project,
  state: Schema.Literals(["active", "archived"]),
  revision: Revision,
  createdAt: Timestamp,
  updatedAt: Timestamp,
  body: noteContent.body,
})
export type Note = typeof Note.Type
export const NoteChange = Schema.TaggedUnion({
  Edit: { ...target, ...noteContent },
  Archive: target,
  Restore: target,
})
export type NoteChange = typeof NoteChange.Type
export class NoteError extends Schema.TaggedError<NoteError>()(
  "NoteError",
  failure,
) {}

const WorkspaceId = Schema.Literal("personal")

export const Tasks = Source.make({
  kind: "tasks",
  id: WorkspaceId,
  schemaVersion: 1,
  snapshot: Schema.Struct({ tasks: Schema.Array(Task) }),
  event: Schema.TaggedUnion({
    Put: { task: Task },
    Removed: { id: Identifier },
  }),
  actions: [
    Action.make("capture", {
      payload: Schema.Struct({
        id: Identifier,
        ...taskContent,
        ...schedule,
        sources: Schema.optionalKey(Task.fields.sources),
      }),
      success: Task,
      error: TodoError,
    }),
    Action.make("change", {
      payload: TaskChange,
      success: Task,
      error: TodoError,
    }),
  ],
})

export const Notes = Source.make({
  kind: "notes",
  id: WorkspaceId,
  schemaVersion: 1,
  snapshot: Schema.Struct({ notes: Schema.Array(Note) }),
  event: Schema.TaggedUnion({
    Put: { note: Note },
    Removed: { id: Identifier },
  }),
  actions: [
    Action.make("capture", {
      payload: Schema.Struct({ id: Identifier, ...noteContent }),
      success: Note,
      error: NoteError,
    }),
    Action.make("change", {
      payload: NoteChange,
      success: Note,
      error: NoteError,
    }),
  ],
})

export type Kind = "tasks" | "notes"
