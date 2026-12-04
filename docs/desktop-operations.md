# Desktop operations

Latest deployment verification: 4 December 2026. The later section below records
the original 29 November handover. This is a handbook, not authorization to
restart services, grant account access or replace the deployment.

## Notes deployment, 4 December 2026

The owner approved deploying notes locally and explicitly approved stopping the
GBFM development backend inside Chad without starting a replacement server.

- Container name remains `chad-desktop-20261129`.
- Current container ID:
  `28d792329d5a1a6e51dc8f0faac37c1abd2333864f00c8bce1044067d8f0b537`.
- Image: `localhost/chad-desktop:notes-6ba5049`, built from source commit `6ba5049`.
- Image ID:
  `894378a68f31a4780653a07b749a648d91a17bef96925c102417002ea60dda34`.
- Same volume: `chad-desktop-data-20261129`.
- Previous container retained, stopped: `chad-desktop-pre-notes-20261204`,
  ID `411b3184dc4c25a7495a1e0fffb3ffd84a4d2eba067fe3b989ada4d90d7b1e6b`.
- Visible Linux Rex workspace/tab: `NIXBIX` / `Chad · desktop runtime`.

The original container's create arguments were reused with only its candidate
name and image changed. The rootless UID/GID mappings and healthcheck matched.
All existing mounts, browser environment settings and loopback publications were
preserved, including `127.0.0.1:19988` for the browser connection.

The enabled user service now pins the new container ID. Its stop command uses
`~/.local/state/chad-notes-deploy-20261204/chad-desktop-stop.ts`, a copy of the
existing helper with only the pinned container ID changed. The original dotfiles
helper had staged work and was not edited. Preserve the deployment-local helper:
the service depends on it. The prior unit is retained beside it as
`chad-desktop.service.before`. The reviewed old stop marker and launcher journal
were archived under `~/.local/state/chad-desktop-start/`, not discarded.

Private evidence and the mode-0600 `before-notes.tar` backup are under
`~/.local/state/chad-notes-deploy-20261204/`. The backup used `--no-home`,
contained no HOME or mounted Claude credential entry, and its extracted database
passed SQLite `quick_check`. Keep the archive private: it contains native secrets.

Verified after replacement:

- Native `chad health` passed, with the daemon ready and no skipped plugins or
  reported problems. Existing Codex, browse and Executor connections remained.
- All 58 todos matched the complete pre-deployment snapshot hash, including
  revisions and content. The existing connected OpenCode `todosList` also
  returned 58 tasks.
- The live MCP endpoint advertised all seven todo tools and six notes tools.
  A real MCP `notesList` matched the REST notes read. No synthetic live note
  was created.
- Unauthenticated notes and MCP requests returned 401. The private dashboard
  browser identity could read notes but still received 401 on `/mcp`.
  The existing bearer credential was reused; no OAuth scope or consent change
  was required.
- The Notes dashboard loaded in a real browser, including search, project/state
  filters and its empty state. The screenshot and snapshot remain private.
- The GBFM backend was not restarted. No replacement development server was
  launched.

OpenCode's first refresh retained the older seven-tool catalog: Chad had
`pool: true`, so releasing one location's connection merely rejoined the shared
connection retained by other locations. Repeated per-location reconnects did not
refresh that pooled catalog.

The completed handoff disabled pooling for Chad only in the existing global
configuration. OpenCode still held the previous resolved configuration snapshot,
so the current location's named Chad runtime connection was also updated to
`pool: false`, reusing its URL and credential without exposing either credential
in arguments or logs. No connection was deleted, no consent was repeated, no
other server was reconfigured and OpenCode was not restarted.

Code Mode then advertised all six notes tools. An actual
`tools.chad.notesList({ state: "all", limit: 100 })` call succeeded through this
chat's refreshed connection and returned the empty notes store. In-chat notes
discovery and read access are now verified.

## Original handover, 29 November 2026

## Instance and access

- Container: `chad-desktop-20261129`.
- Container ID:
  `588c8af5132f683764a3415e8f706b16482c1757d2f92704a7a0965bff56e1d7`.
- Image tag: `chad-desktop:features-20261129`.
- Local image ID:
  `937e9de5bc351d104a59ebdd4dd96ec283d3599d14e8f35c15950e45a02f3763`.
- Unchanged volume: `chad-desktop-data-20261129`.
- Retained previous container: `chad-desktop-pre-features-20261129`, stopped.
- Visible Linux Rex workspace/tab: `NIXBIX` / `Chad · desktop runtime`.
- Default model: persisted, logged-in `openai/gpt-6.1-sol`, no effort suffix.
- Discord: existing bot, owner allowlist, mention-only channels and DMs.

The private dashboard uses `https://<desktop-tailnet-name>:9447/`.
Find the actual URL locally with `nix develop -c tailscale serve status`;
do not publish the private hostname.
Its four panels use native Chad data. Browser dashboard identity does not grant
MCP access; `/mcp` remains bearer-only.

Rootless host publications are loopback-only: `8788 -> 8788` and
`4101 -> 8789`. Host-status port 8790 has no host publication. Metrics use seven
individual read-only proc mounts and measurements of `/data`, not a broad host
filesystem mount. Host-status, Sentry and Todos tokens are held in Chad's native
secret store. Only the OpenCode Todos client credential file on the host is mode
0600 and used through a `{file:...}` reference. The one-off transfer file inside
the volume was removed after the client proof. Never print credential values.

## Health, startup and stop

From the source checkout:

```sh
systemctl --user is-enabled chad-desktop.service
systemctl --user status chad-desktop.service --no-pager
nix develop -c docker exec chad-desktop-20261129 chad status
nix develop -c docker exec chad-desktop-20261129 chad health
```

The user unit at `~/.config/systemd/user/chad-desktop.service` is enabled.
Starting it on the already-visible instance and checking `chad health` passed.
Its fixed `ExecStop` uses the visible runtime wrapper.
A successful launcher unit is not itself a daemon health check.
**No real OS reboot was performed.** Cold-boot Rex restoration and service
startup remain unproven.

To stop intentionally:

```sh
systemctl --user stop chad-desktop.service
```

The wrapper records a stop latch for the pinned container and current OS boot.
Automatic retries and another startup attempt must respect it. Do not use
`systemctl restart` as a generic recovery command: its stop can latch the same
boot's subsequent start.
An intentional same-boot resume requires reviewing the container identity and
wrapper state under `~/.local/state/chad-desktop-start`, explicitly archiving the
matching `stop.json` marker, and then starting the unit. The wrapper must reuse the
intended visible Rex tab.
Do not clear a marker merely to force a retry. To keep Chad off across future
boots, explicitly disable the startup unit as well.

`oracle.service` is disabled and inactive. The running tunnel no longer has
`Wants`/`After` dependencies on Oracle. Do not start Oracle's responder alongside
Chad or restart unrelated services to fix an account connection.

## Sentry intake and investigations

The existing URL is restored through the tunnel:
<https://oracle-alerts.planetaryescape.co.za/alerts/sentry>.
An unsigned POST returned 401. A probe signed with the existing key passed the
signature boundary and returned 400 `invalid_payload` for an empty non-alert
body. No synthetic alert was admitted. This is the old endpoint, not a new public
read API.

The native signing secret was privately provisioned from the existing Sentry
configuration through CLI input, without printing it. Organization scope is
preserved: the 14 registered mappings do not exclude new projects in the
configured organization. Organization/event URL checks and signature validation
still apply.

`investigationsEnabled` remains false. Intake can persist alerts while personal
Executor inspection is unverified. A receipt marked `scheduled` means native
timer acceptance, never completed investigation or remediation.

## Owner consent still needed

Chad's Executor MCP connection is configured but needs sign-in. Its advertised
`mcp` and `offline_access` policy does not prove the granted Sentry permissions.
Use an owner-approved, read-only Sentry profile on the personal connection.

In a native Chad DM, ask it to post the secure Executor sign-in button using
`requestMcpLogin`, without starting an investigation. Alternatively, inspect
the configured server name and log in from a visible Rex terminal:

```sh
nix develop -c docker exec chad-desktop-20261129 chad status --json
nix develop -c docker exec -it chad-desktop-20261129 chad mcp login executor
```

`chad status --json` shows the configured MCP names; `executor` is already
configured. Complete consent in the secure flow. Do not paste credentials or
callback URLs into chat or command arguments. Native MCP login automatically
rebuilds the MCP layer after a successful grant; do not manually restart all
servers. After discovery refresh, compare requested and granted access and verify
a bounded Sentry read. A token refresh cannot expand grants. Preserve the existing
connection; do not default to logout, connection replacement or an OpenCode
restart. Keep investigations off until verification and explicit enablement.

GitHub authentication is absent, as verified with `gh auth status`. Native editing
and checks passed the non-production proof below, but no GitHub push or PR
publication occurred. A real ready-for-review PR remains unproven and blocked on
owner consent through GitHub's secure login flow. If the owner chooses to sign
in, use a visible Rex terminal and review the requested permissions before
approving:

```sh
nix develop -c docker exec -it chad-desktop-20261129 gh auth login --hostname github.com --git-protocol https --web
```

Do not copy a broad host GitHub token into Chad or post device codes in chat.
Do not equate a prepared PR description with a published ready-for-review PR.

## Native coding proof

The real `openai/gpt-6.1-sol` model, without an effort suffix, completed native
editing and check work in `/data/home/src/chad-native-coding-proof-20261129`.
A gated private Local RPC transport reached the same daemon, with no bot token
or credential copying and no second Discord responder.
The nonce-correlated receipt identified session
`97f0ef75-8bb2-4800-b0b5-9be5e845c6cc`, turn `t_ffcbcab01d8a`, outcome `answered`.

Independent review read `sum.ts`, `check.ts` and `PR_DESCRIPTION.md` and confirmed
the expected TypeScript addition function returning `a + b`. The original
deterministic check passed on independent rerun, as did three additional cases:
`(7, 11) = 18`, `(-4, -9) = -13` and `(0, 52) = 52`.
The correlated native script log also recorded the initial assertion failure,
independently confirming the reported failing check before the fix.

`git diff --cached --check` exited 0. Exactly four files were staged:
`PR_DESCRIPTION.md`, `check.ts`, `package.json` and `sum.ts`, with no unstaged
diff, remotes or commits. The fixture is retained. Helper evidence stayed in
private Rex logs; no contents were uploaded.
The temporary `coding-proof-20261129` local connection was removed after the
answered turn and independent checks. The connection list confirmed Discord
only.

## Todos and retained history

The approved import verified 49 native todos, preserving original status and
sources plus Oracle revision, timestamp and assignee provenance. The full private
snapshot remains at `/data/home/imports/oracle-task-snapshot-20261129.json`.
Capture did not execute work or relabel old executions as Chad runs.

OpenCode's `chad` MCP connection exposed actual `tools.chad.todosList`; its fresh
read returned all 49 tasks with provenance. The source remained unchanged in the
fresh comparison. The persisted Oracle MCP connection is disabled, and legacy
tools disappeared from current-location discovery. No OpenCode restart or
all-location reload was used.
`chad-opencode-delegation-20261129` remains a todo, not an implemented capability.
The compatibility-named `oracle` skill now routes capture, status and triage to
Chad, forbids writes to the old authority or restarting Oracle, and retains its
legacy body as reference. This local skill change was not staged or published
with the committed and pushed Chad source changes.

## Preserve the deployment

### Private backups

With the approved read-only host Claude credential mount, **do not run plain
`chad backup -`**: its default includes HOME and therefore the mounted credential.
Read-only mount approval is not approval to copy host credentials or HOME.
For a backup to an explicitly chosen private file, use a visible Rex terminal:

```sh
umask 077
set -o noclobber
nix develop -c docker exec chad-desktop-20261129 chad backup --no-home - > /PRIVATE/OWNER-CHOSEN/chad-post-handover.tar
```

Choose a new file in an owner-only directory; do not overwrite an existing
archive. `--no-home` includes native database, secret-store and apply state, but
excludes HOME, including projects and the private import archive. Back those up
separately only with approved credential exclusions, never a blind HOME copy.
The resulting native backup still contains secrets: keep it private and never
upload it as test evidence.

The pre-upgrade backup initially included the mounted host credential. Only its
exact copied credential entry was removed with GNU Tar `--delete`; the other
entry count and mode 0600 were verified. No credential values were printed or
uploaded, and no live volume or credential mount was modified. The fresh
post-handover backup uses `--no-home`. Both archives remain owner-only.

### Container identity and rollback

Recreating this rootless container requires `--userns=keep-id` and the existing
mount mappings. A candidate without that mapping was refused before starting;
the data stayed unchanged. No recursive `chown` was used. Only the `/data/home`
top directory needed ownership correction to `1000:1000`. At that correction,
its only existing content was the root-owned Claude mount. The approved
read-only credential mount remained unchanged.

Keep the named volume and stopped previous container. Before any rollback,
stop Chad through the wrapper and verify it has exited. Review the replacement
image, user mapping, mounts, publication and pinned startup identity before
starting anything. Never let two responders use the shared bot.
