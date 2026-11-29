# Desktop development

This is the development baseline for the [desktop fork scope](./desktop-fork-scope.md),
not evidence of completed onboarding, Claude integration or deployment.

## Baseline commands

Run from the repository root. Keep upstream's Node 26, pnpm 12 and vendored
Effect snapshot through the repository's Nix environment. Do not substitute Bun
or upgrade the snapshot for this baseline.

```sh
nix develop -c node --version
nix develop -c pnpm --version
nix develop -c pnpm install --frozen-lockfile
nix develop -c pnpm check
nix develop -c pnpm test
```

`pnpm check` builds, type-checks, runs oxlint and checks Prettier formatting.
`pnpm test` builds automatically and runs the types, unit, daemon and process
layers. These tests use fakes and temporary state, not real Discord credentials
or a model login. Neither command proves that Claude or Discord works live.
Installation and checks write dependency and build artifacts.

Inspect existing processes before starting work. Run long-running or interactive
commands in a named, visible Rex tab; reuse the intended baseline tab rather
than starting another install or test run.

## State and service boundaries

- The source checkout is not the running assistant's customization repo.
  Native self-editing uses `/data/repo/work`; apply/revert manages that tree.
- Reserve fresh development data for live checks. Chad defaults to `/data`;
  `CHAD_DATA` changes the data root and `CHAD_SOCKET` can override its Unix socket.
  Do not run host `serve` or setup commands against implicit defaults.
- Do not reuse Oracle's state, databases or unrelated service configuration.
  The owner approved reusing its Discord bot and token only after real Claude
  verification and after work drains, including replacing slash commands.
  Keep the old responder running until those handover conditions hold.
- Keep credentials out of chat, committed files and captured command output.
  Account access and onboarding require their own explicit approval.

## Next proof

The owner selected Clanka's direct Claude Code provider and an isolated container
for the first live proof. Keep model calls in Claude Code and execution in Chad.

The image provisions Claude Code 2.1.326 for amd64 and arm64, verifying the binary
against pinned SHA256 checksums from its
[release manifest](https://downloads.claude.ai/claude-code-releases/2.1.326/manifest.json).
That manifest lists the pinned Agent SDK 0.3.325 as a tested wrapper. Claude's
auto-updater and manual updates are disabled in the image; change the version and
checksums together, rebuild, and verify rather than mutating the running binary.
No Claude credentials are included.

The isolated model-only proof passed through Chad's real model layer with
`claude/default`, returning `CHAD_CLAUDE_OK`. The standalone CLI trial passed
and saved the Claude setting. The live proof caught a bundled CLI resolution
failure, fixed by declaring the existing SDK version as a direct dependency.
An image regression checks that the CLI reaches executable discovery without
credentials or a model request.

The owner approved the initial Discord handover after this proof and after
existing work drains, before the feature plugins are ready. Use separate Chad
state, the approved bot, and mention-only behavior. Live Discord steering,
stopping, restart persistence and native apply/revert remain acceptance checks;
the model-only proof does not establish them.

For the live proof, configure an explicit `CHAD_MODEL=claude/<model>`. A persisted
`state/model` takes precedence, so inspect the selected model before making a
request. Do not launch setup against an implicit upstream OpenAI default.
Choose the exact model when verifying account entitlement. Authentication stays
with Claude Code under the container's `/data/home`, not Chad's Codex or
Antigravity token stores. The owner may complete login in a visible terminal.
For this proof, the owner approved mounting only the desktop
`.claude/.credentials.json` read-only. Do not mount the desktop home or copy its
credential directory.
Starting a Claude-configured daemon can make a real model-check request, even
without a Discord connection. It is not a read-only account check.

## Current desktop instance

The owner-approved Discord handover ran on 29 November 2026 after the real Claude
proof, queue checks and verification of the bot's effective channel permissions.
Oracle's responder is stopped; its databases and other services were not removed.

- Image: `chad-desktop:fa89ee2`, pinned from the verified local build.
- Container: `chad-desktop-20261129`.
- Separate volume: `chad-desktop-data-20261129`.
- Visible Linux Rex tab: `NIXBIX` / `Chad · desktop runtime`.
- Model: persisted `openai/gpt-6.1-sol`, no effort suffix, fast mode off.
  Subagents and the summarizer inherit the main model. Native Codex sign-in and
  the real model trial passed; the earlier Claude route remains available.
- Discord: existing bot, human owner allowlist, mention-only channels and DMs.
- Checked: daemon ready, gateway connected, `chad health` passes, six Chad slash
  commands registered. Two owner-authored Discord turns answered through Claude
  before the later Sol model change.

This is a foreground instance, not an installed reboot-persistent service.
Oracle's startup configuration was not disabled, so reboot behavior still needs
an explicit follow-up. Codex uses Chad's own writable credential store and native
refresh support. The optional read-only Claude authentication mount is not proof
of durable Claude refresh behavior.
The old service's Sentry intake is paused; the replacement plugin is not built.

Inspect this instance with `nix develop -c docker exec chad-desktop-20261129 chad status`
and `nix develop -c docker exec chad-desktop-20261129 chad health`.
Do not start another responder on the shared bot. Before any rollback, stop Chad
cleanly and verify it has exited before restarting the old responder.
