import { Action, Source } from "@yielded/sync"
import { Schema, Struct } from "effect"
import * as N from "../workspace/Note.ts"
import * as T from "../workspace/TodoModel.ts"

/** The one workspace both sources serve; a sync address names it. */
export const WorkspaceId = Schema.Literal("personal")

export const Tasks = Source.make({
  kind: "tasks",
  id: WorkspaceId,
  schemaVersion: 1,
  snapshot: Schema.Struct({ tasks: Schema.Array(T.Todo) }),
  event: Schema.TaggedUnion({
    Put: { task: T.Todo },
    Removed: { id: T.Identifier },
  }),
  actions: [
    Action.make("capture", {
      payload: T.Capture.mapFields(Struct.omit(["authoredBy", "handoff"])),
      success: T.Todo,
      error: T.TodoError,
    }),
    Action.make("change", {
      payload: T.Change,
      success: T.Todo,
      error: T.TodoError,
    }),
  ],
})

export const Notes = Source.make({
  kind: "notes",
  id: WorkspaceId,
  schemaVersion: 1,
  snapshot: Schema.Struct({ notes: Schema.Array(N.Note) }),
  event: Schema.TaggedUnion({
    Put: { note: N.Note },
    Removed: { id: N.Identifier },
  }),
  actions: [
    Action.make("capture", {
      payload: N.Capture.mapFields(Struct.omit(["authoredBy", "handoff"])),
      success: N.Note,
      error: N.NoteError,
    }),
    Action.make("change", {
      payload: N.Change,
      success: N.Note,
      error: N.NoteError,
    }),
  ],
})

export type Kind = "tasks" | "notes"
