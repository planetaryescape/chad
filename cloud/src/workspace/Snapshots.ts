import { Effect, Schema } from "effect"
import * as Catalog from "./CatalogModel.ts"
import * as Graph from "./CatalogGraph.ts"
import * as Note from "./Note.ts"
import * as Todo from "./TodoModel.ts"

export const SnapshotBundle = Schema.Struct({
  tasks: Todo.Snapshot,
  notes: Note.Snapshot,
  catalog: Catalog.Stored,
})
export class SnapshotError extends Schema.TaggedError<SnapshotError>()(
  "SnapshotError",
  { reason: Schema.Literals(["invalid_input", "corrupt_store"]) },
) {}
export const convertSnapshots = Effect.fn("Workspace.convertSnapshots")(
  function* (input: unknown) {
    const parsed = yield* Schema.decodeUnknownEffect(SnapshotBundle, {
      onExcessProperty: "error",
    })(input).pipe(
      Effect.mapError(() => new SnapshotError({ reason: "invalid_input" })),
    )
    const tasks = parsed.tasks.tasks
    const notes = parsed.notes.notes
    const catalog = parsed.catalog.catalog
    if (!Graph.validSnapshot(catalog, notes, tasks)) {
      return yield* new SnapshotError({ reason: "corrupt_store" })
    }
    return { tasks, notes, catalog: Graph.ordered(catalog) }
  },
)
