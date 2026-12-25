# Chad UI

An isolated Effect UI frontend. Native task persistence and private HTTP access belong to Chad, not this package. Task status changes never start work.

This slice implements multi-page task browsing, server-side search and filtering, URL-backed view state, capture, edit, status changes, completion, cancellation, and simple batch triage. Activity, Host, and Sentry read native projections, with explicit unavailable and not-configured states.

Notes supports capture, full Markdown-source reading, editing, archive and restore.
Its search runs on the server across titles and bodies, with project/state filters
and cursor pagination. Notes remain reference material, separate from todos.

## Package boundary

Use Node 26 and Bun 1.4.5 through the repository's Nix environment. This package has its own committed `bun.lock` and hoisted install configuration. Do not install its dependencies into the core workspace. Published Effect dependencies use 4.2.1; the unpublished UI and UI-kit packages retain their compatible snapshot.

The browser uses `effect@4.1.5`. UI, UI Kit, and DevTools are pinned together to snapshot `03ad588`. The production image should receive only this package's built `dist/`, never its dependency tree. No backend modules are imported.

From the repository root, install with `nix develop -c bun install --cwd ui`, then validate with `nix develop -c bun run --cwd ui check`. Check peer contracts with `nix develop -c bun scripts/check-peers.ts ui`. Keep the frontend lockfile separate from the root dependency graph.

Vite listens on loopback port 4320. `/api/todos`, `/api/notes`, `/api/activity`, `/api/host`, and `/api/sentry` must be served on the same origin, either by the native server serving built assets or an explicitly configured development proxy. There is no guessed backend port, token configuration, or authentication UI.

DevTools packages are pinned but not activated. There is no inspector server, dispatch endpoint, hot bridge, overlay, or WebMCP surface in this slice.

## Behavior boundaries

- Each `/api/todos` request asks for at most 100 tasks; the UI follows cursors automatically up to 5 pages (matching the 500-task store cap) and exposes Previous/Next page if more exist. Search, project, and scope filters run on the server and are synced to URL search params.
- Mutations carry the displayed revision and never retry automatically. Deterministic `invalid_input` rejections keep the draft editable without blocking; conflict or uncertain failures preserve the draft, block further writes, and ask for an explicit refresh. A successful reconciliation read discards the old draft; it does not replay the request or prove an ambiguous operation failed.
- New tasks auto-suggest a stable ID slug from the title until the owner edits the Task ID field. Capture creates no sources in this slice; existing source evidence remains visible and edit does not rewrite it. Done and cancelled tasks are terminal and omit edit actions.
- Native Scene tests cover component behavior. Play tests replace the HTTP client through an Effect Layer. Neither proves browser authentication, layout, durable storage, or server crash recovery.
- Notes fetch full content before editing, never an excerpt. Markdown is displayed
  as text, without interpreting HTML. Failed saves preserve the draft, disable
  further writes and require explicit refresh; requests are never replayed.
- The selected section refreshes every 30 seconds while the document is visible and the window has focus, and refreshes once on return. Native query intervals wait for the previous read to settle. Inactive sections remove their watchers but retain their last view, drafts, selections and cursor. Activity and Sentry request 20 records at a time. Failed refreshes retain the previous snapshot with a stale warning.
- Saving pauses automatic reads, not the mutation. Failed or uncertain writes stay blocked until an explicit successful reconciliation; automatic refresh never discards drafts or unblocks edits. Catalog refresh preserves the selected graph's last explicit inspection and project draft baselines.
- Removing watchers stops polling, not necessarily an already-started read. That bounded read can finish after blur or navigation. Existing HTTP read deadlines remain 15 seconds per request. Disposing the mounted app releases subscriptions, listeners and its query cache. Browser termination does not guarantee finalizers run.
- Host freshness is the server's evaluation at the displayed read time. Samples come from mounted host counters and the configured data volume, not substituted container counters. Unavailable signals display their reason, never a synthesized zero. PSI avg10 values are already percentages; usage ratios are fractions.
- Activity renders only turn metadata. A missing outcome is Unfinished, not a claim that a turn is running or queued. A missing timestamp, ID, model, or origin is not invented.
- Sentry pending means admitted. Scheduled means a native one-off timer was accepted, not that investigation began or completed. An empty page does not prove there are no Sentry issues.

## References

Presentation, query decoding, stale-read handling, and native test patterns are adapted from the adjacent Oracle checkout's `ui/src` and `ui/test`, without Oracle's worker or execution authority.

- [Pinned Effect UI source and snapshot instructions](https://github.com/Effect-TS/ui/tree/03ad588bdf4d0a29b1642734e997accefddeb3d9)
- [Ratstack: UI behaviour is a scene](https://ratstack.sh/lore/ui-behaviour-is-a-scene), whose Foldkit examples are principles, not this snapshot's API.
- [Ratstack: structure Effect by domain](https://ratstack.sh/lore/structure-effect-by-domain)
- [Ratstack: durability](https://ratstack.sh/skills/durability), particularly truthful acknowledgements and no replay of uncertain effects.
