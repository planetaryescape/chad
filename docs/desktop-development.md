# Desktop development

Development baseline for the [desktop fork scope](./desktop-fork-scope.md).
The desktop handover and native feature deployment have run. See the
[operations handbook](./desktop-operations.md) for the live instance, startup,
account blockers and safe stop procedure.

## Build and checks

Run from the repository root through its Nix environment. Use Node 26 for the
daemon and its tests, Bun for package management, and the published Effect
versions declared in the root catalog.

Root and UI use TypeScript 7.0.2, the newest stable compiler supported by
`@effect/tsgo` 0.78.0. Its supported newer compilers are prerelease or development
builds, and stable 7.1.2 is unsupported. The root prepare script keeps Effect
diagnostics enabled. Recheck the supported compiler table before upgrading.

```sh
nix develop -c node --version
nix develop -c bun --version
nix develop -c bun install --frozen-lockfile
nix develop -c bun run check
nix develop -c bun run test
nix develop -c bun run test:image
```

`bun run check` builds, type-checks, runs oxlint and checks Prettier formatting.
`bun run test` builds and runs the types, unit, daemon and process layers.
The image layer uses Docker or Podman. Tests use fakes and temporary state, not
real Discord credentials or model accounts. They do not prove live account access.
Installation and checks write dependency and build artifacts.

Inspect existing processes first. Run persistent or interactive work in named,
visible Rex tabs; do not start duplicate installs, tests or responders.

## Recorded delivery and evidence

Delivered source slices, all pushed:

- `dc59cba`: native plugins.
- `05feb83`: static Effect UI dashboard.
- `a9d6805`: visible runtime wrapper.
- `5c15a2b`: Oracle task importer.

Recorded verification on 29 November 2026:

- The final full repository run passed 216 tests across 94 files, including
  the nine operations fixtures.
- Five UI tests across four files and the production build passed.
- Eight image tests passed separately.
- Static checks reported zero errors and warnings. A nonblocking
  `AbortController` style suggestion remained.
- All four private dashboard panels rendered in a browser. Snapshots and
  screenshots stayed local; no screenshots were uploaded.
- Todos, host, activity and Sentry HTTP reads returned 200. Browser identity on
  `/mcp` returned 401 deliberately: MCP still requires bearer authentication.
- Image verification used `chad-test:image`.

Do not count the operations fixtures again or combine these into a single suite
total. Native editing, checks and PR-description preparation passed the live
non-production proof described in the operations handbook. GitHub push and
ready-for-review PR publication remain unproven and blocked on owner consent.
Chad's Executor consent is also pending. No real OS reboot test has run.

## State boundaries

- The source checkout is not the running customization repo. Native self-editing
  uses `/data/repo/work`; apply/revert manages that tree.
- Use separate development data for live checks. Chad defaults to `/data`;
  `CHAD_DATA` changes the root and `CHAD_SOCKET` can override its Unix socket.
  Do not run host setup or `serve` against implicit defaults.
- Chad's SQLite workspace now owns the imported todos. The approved import
  preserved Oracle provenance, not Oracle's worker runtime or database authority.
- The Discord handover has happened. Never run a second responder on the shared
  bot. Keep the old container and Oracle history until an explicit retention
  decision; do not remove or recursively change ownership of the live volume.
- Keep credentials, callback codes and raw private payloads out of chat, source,
  screenshots and captured output. Account consent remains an owner action.

## Model proof boundaries

The earlier direct Claude Code proof passed through Chad's real model layer with
`claude/default`, returning `CHAD_CLAUDE_OK`. Two owner-authored Discord turns
answered through Claude before the later Sol switch. The current persisted
default is `openai/gpt-6.1-sol`, without an effort suffix, and its native login
remains active.

The optional Claude route remains available through the approved read-only
credential mount. That mount does not prove durable Claude refresh behavior;
do not broaden it to a home mount or copy host credentials.
Starting a Claude-configured daemon can make a real model-check request even
without Discord. A persisted `state/model` takes precedence over `CHAD_MODEL`,
so inspect the selected model before a trial.

The image pins Claude Code 2.1.326 and verifies platform binaries against its
[release manifest](https://downloads.claude.ai/claude-code-releases/2.1.326/manifest.json).
Updates are disabled in the image. Change the pinned version and checksums,
rebuild and verify rather than updating a running binary.
