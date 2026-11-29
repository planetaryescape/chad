# Desktop fork scope

Status: owner-approved direction and feature scope, 29 November 2026.
Implementation is starting with the foundation and Claude integration.

## Direction

This is Chad, not a new framework around Chad or a continuation of Oracle's
runtime architecture. Prefer upstream core behavior and native plugins.

- Main deployment: Linux desktop.
- Keep Chad's runtime, package manager, pinned Effect snapshot, native agent
  execution and self-edit/apply/revert workflow.
- Use the repository's Nix development environment and follow `AGENTS.md`.
- Keep the verified direct Claude route. The owner's later default is
  `openai/gpt-6.1-sol` with no effort suffix, using native Codex authentication
  when no OpenAI API key is configured. A live change must pass its model trial;
  do not replace the working Claude setting before authentication is ready.
- Add features through Chad's plugin API unless a concrete core limitation
  requires a small, tested change.
- Do not add the former isolated proposal worker or separate PR publication
  service as default architecture.

## First-version scope

| Capability          | Desired behavior                                                        |
| ------------------- | ----------------------------------------------------------------------- |
| Todos               | Native plugin with desktop SQLite-backed storage and batch triage       |
| OpenCode access     | MCP operations over that same authoritative task store                  |
| Sentry inspection   | Personal Sentry connection through Executor                             |
| Sentry alerts       | Authenticated intake, deduplication and Discord investigations          |
| Coding and PRs      | Chad's native agent tools, repository skills and GitHub access          |
| OpenCode delegation | Deferred todo, not part of the current implementation                   |
| Host status         | Linux resource summaries and useful sustained-pressure warnings         |
| Dashboard           | Private Effect UI interface for tasks, activity, alerts and host status |

Discord remains the native conversation interface. The dashboard and OpenCode
must use the same plugin operations and data, not parallel task stores.
Keep Effect UI, DevTools and UI Kit on matching versions.

Import existing open todos later with source identity and provenance. Preserve
the old records as history rather than claiming old executions were Chad runs.
Creating a todo does not start execution.

## Delivery order

1. Establish the fork, reproducible development and a verified Claude route.
2. Implement todos and MCP access over one store.
3. Verify native coding through a ready-for-review PR in a non-production fixture.
4. Add Sentry inspection/intake and host status plugins.
5. Build the private Effect UI dashboard.
6. Review and explicitly approve replacement of existing live tooling.

Each slice includes the relevant public behavior and failure/recovery scenarios,
using the existing test layers rather than a second test framework.

## Foundation acceptance

- Baseline dependencies, build and tests work in the pinned Nix environment.
- A real supported Claude configuration works without exposing credentials.
- An owner can converse, steer and stop work through Discord.
- Conversation state survives a restart.
- Native apply/revert works against separate development data.
- No existing service, Discord connection or database is taken over implicitly.

Upstream currently rejects the direct `claude` provider because Claude Code is
not shipped. The owner approved using Clanka's existing direct Claude Code
provider and an isolated container for the first live proof. Keep Chad's native
agent loop, tools and history. Provision Claude Code and authenticate separately
in development state; do not copy host credentials or assume a gateway account.
`claude/default` passed a real isolated-container request and live Discord turns.
The later Sol default passed native Codex sign-in and its real model trial.
The live setting is `openai/gpt-6.1-sol`, with subagents and the summarizer
inheriting it and fast mode off.

## Operational boundaries

Use separate Chad state. The owner approved read-only access to the desktop
Claude authentication file for the isolated proof, without a broad home mount or
credential copying. The owner also approved reusing the existing Discord bot,
token and channel, and switching its responder after real Claude verification
and after existing work drains. Replacing the bot's slash commands is approved;
use Chad's mention-only default, not a no-mention channel.

Do not import existing databases, change account grants or reuse unrelated
service configuration. Keep the old responder running until the approved
handover conditions hold.
Use secure authorization flows, never credentials in chat or committed files.

Run persistent commands in named, visible Rex terminals. Record useful evidence
and close temporary exited terminals. Do not start duplicate services.

The recent Sentry delegation and GBFM snapshot blockers are context for making
access explicit, not a requirement to port the former execution framework.
Neither swapping engines nor adding an MCP configuration transfers another
client's account access automatically.
