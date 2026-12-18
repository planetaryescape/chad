# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

One owner (a solo developer) who runs chad on their own machine and reaches the dashboard privately over Tailscale. They open it at a desk, on a large monitor, beside terminals and an editor, during working sessions. Discord and MCP clients (Claude Code, OpenCode) are the other ways the same owner reaches the same data.

## Product Purpose

chad is a self-hosted Discord assistant that writes its own plugins. The dashboard is the owner's private window into what chad keeps on their behalf: tasks (a personal backlog across projects), notes (Markdown reference material), activity (turn metadata), host health (mounted host counters and the data volume) and Sentry intake. Success is the owner being able to see the state of their work and their machine at a glance, and change a task or note without fighting the UI.

## Positioning

One process, one volume, one owner. The dashboard is not a team product or a SaaS: it is a personal instrument for a single person's backlog, notes and machine, backed by the same store the agent reads and writes.

## Operating Context

- Tasks and notes are also captured and edited by agents through MCP and Discord, so records arrive with long, agent-written titles and bodies.
- Status changes record intent; they never start work. The UI must not imply that moving a task runs anything.
- Reads are paginated (100 tasks, 20 activity/Sentry records), fetched on first visit and explicit refresh, never polled. Mutations carry a revision and never retry.
- Host values distinguish unavailable from zero; PSI avg10 values are percentages, usage ratios are fractions.

## Capabilities and Constraints

- Frontend: `@effect/ui` (pinned snapshot) and `effect` 4.1.5, built with Vite, served same-origin by the daemon from `ui/dist`.
- Panels: Tasks (board and list, search, capture, edit, status, complete, cancel, batch triage), Notes (search, filters, capture, read, edit, archive, restore), Activity, Host, Sentry.
- No authentication UI; access is the tailnet.

## Brand Commitments

- Name: chad, lowercase in prose.
- Mark: the black-and-white portrait at `assets/chad.svg` (bearded, square-jawed man, three-quarter view, slight grin).
- Voice: plain, direct, slightly dry; no hype.

## Evidence on Hand

Real data on the owner's instance (tasks, notes, host samples). No screenshots, testimonials or metrics to publish; nothing public-facing.

## Product Principles

- State at a glance: what is waiting on the owner should be obvious without reading.
- Truth over reassurance: show unavailable, stale and unknown as they are.
- Writes are deliberate: one record, one revision, no silent retries.
- Dense but calm: a working instrument for long sessions, not a showcase.
