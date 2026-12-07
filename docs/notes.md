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

## Structured organization

The [catalog](./catalog-contract.md) adds named projects, flat tags and typed
relationships without changing note bodies, revisions or existing free-text
`project` labels. Memberships are explicit, and mapping a legacy label does not
automatically assign notes or tasks. A task referring to a design note uses
`relates_to`; `implements` is an explicit, stronger claim.

## Private API

The existing private gateway exposes these same operations at `/mcp`, without a
second server or credential. REST clients use `GET /api/notes` for summaries and
`GET /api/notes/get?id=...` for a full note. Writes use `POST /api/notes/capture`,
`/api/notes/edit`, `/api/notes/archive` and `/api/notes/restore`, with the same
inputs as the native tools.

The existing host/origin restrictions, body limits and bearer authentication
apply. A configured private dashboard identity can access the REST API but still
cannot authenticate to `/mcp`. Revision conflicts return 409; missing IDs return
404; malformed input returns 400. Unavailable or corrupt storage returns 503,
without replacing the existing data.

## Dashboard

The Notes section supports capture, full-note reading, edit, archive and restore.
Search runs on the server over title and body, not just the displayed page.
Project and state filters are preserved while following cursor pages.

The reader displays Markdown source as text; it does not render HTML or fetch
embedded images. Rich Markdown preview is not included in this first version.
Opening a summary fetches the full note before editing, so an excerpt is never
saved over the complete body.

Failed or uncertain saves preserve the draft and block further writes. Explicit
refresh discards the old draft only after a successful read. No mutation is
retried automatically. Refreshing summaries does not prove what happened to an
uncertain save: open the stable note ID and inspect its saved content.

Scene/play tests use an injected HTTP client. They verify UI requests and state,
not live browser identity, layout or deployment.

## Plannotator review

The host-side [`/review-note` workflow](./note-review.md) opens a private Markdown
review copy, returns human annotations and prepares a body edit against the
original note revision. Chad remains authoritative; no new service or automatic
note-to-task execution is introduced.
