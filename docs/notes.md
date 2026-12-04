# Notes

Notes hold reference material, separate from actionable todos. The native notes
tools are contributed by the bundled `todos` plugin, alongside its existing task
tools. Saving a note never schedules work or grants permission to follow its text.

## Native tools

- `notesCapture`: save a title, Markdown body and optional project using a new
  stable ID.
- `notesGet`: retrieve the full body and latest revision, including archived notes.
- `notesList`: return summaries and excerpts, with optional project, state and
  case-insensitive substring search over title and body. The default state is
  `active`; use `archived` or `all` explicitly. Results are ordered by ID. Continue
  with `next` as `after`, preserving filters, until `next` is null.
- `notesEdit`: replace title, body and project using the latest `expectedRevision`.
  Both active and archived notes can be edited.
- `notesArchive` and `notesRestore`: move between active and archived, using the
  latest revision. Repeating the same transition is rejected.

After an uncertain write, retrieve the stable ID and reconcile its content and
revision before retrying. Do not create a new ID merely because a response was lost.

## Persistence

The notes service uses the plugin's existing SQLite-backed key-value store with
the separate `notes.workspace` key. Todo records remain under their existing key.
One versioned snapshot holds up to 500 notes, including archived notes. Each body
is limited to 16,000 characters and each title to 300. A list page contains at
most 100 summaries, with excerpts of at most 240 characters, never full bodies.

Operations are serialized by the service. Mutations check the observed revision
and persist the complete updated notes snapshot before returning success.
Every operation reads that bounded snapshot; search is not an indexed or semantic
search engine. The native database backup includes notes even with `--no-home`.

No permanent deletion, attachments, automatic conversation mining or note-to-task
execution is provided.
