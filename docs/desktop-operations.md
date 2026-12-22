# Desktop operations

Latest deployment verification: 7 December 2026. Earlier sections below record
the preceding deployments and handover. This is a handbook, not authorization to
restart services, grant account access or replace the deployment.

## Catalog and Engraved Note deployment, 7 December 2026

The owner approved the catalog implementation, live deployment and additive
organization of existing records, then explicitly requested the latest Engraved
Note redesign and focus-aware refresh. The reviewed source is recorded in
`a316fb3`, `cd9c4cc`, `0eb715d`, favicon follow-up `f563262`, Catalog layout
`fcb4f17` and Refresh command fix `da6fe4c`. The final release
was built from exact tree `9c6e5d11c21deb686c02b3208828ed7ca6fc68c0`,
not an unreviewed dirty checkout.
Concurrent design documents and authoring artifacts were left untouched.

- Container name: `chad-desktop-20261129`.
- Container ID:
  `bda0fd072514a82c181ba7d813b056643ff240d9210e0f7ab29a60f85d75d57b`.
- Image: `localhost/chad-desktop:refresh-9c6e5d11c21d`.
- Image ID:
  `80814e3faa9415b5bfd9ebf0dad8378cfecb46b8ff736400c9aacb0efaeb1dcc`.
- The existing volume, accounts, customization/apply state, environment, nine
  mounts, actual UID/GID mappings, loopback publications and healthcheck matched
  before and after startup.
- Native health was ready with no problems or skipped plugins. Shutdown exited
  cleanly without a deadline cut. Only the specifically abandoned worker-spec
  review was terminated; unrelated work was not stopped.

Catalog metadata uses the versioned `catalog.workspace` plugin-store key.
No daemon table migration was needed. The additive population reached revision
166 with 15 projects, seven tags, ten legacy mappings, 69 memberships, 36 tag
assignments and 28 canonical relationships. Eleven ambiguous records remained
unassigned. The population and subsequent deployment preserved all 67 todos and
12 full notes, including content, revisions, statuses and provenance. Later
tracking-task progress updates are separate intentional mutations.

The final Refresh release took a fresh baseline of 67 todos and 13 notes,
preserving the additional note created between deployments. Catalog revision
166 and all associations were unchanged. Never restore an older record count
over legitimate owner activity.

The existing OpenCode connection was rediscovered without account replacement,
new consent or scope expansion. Its 30 tools comprise the existing 13 operations
and 17 catalog operations. Actual MCP catalog reads, project queries and bounded
neighborhood reads succeeded. Unauthenticated catalog/MCP requests remained 401;
the private browser identity could read catalog data but could not access MCP.

The Engraved Note gate passed 226 core tests, 20 UI tests, checks and the
production UI build. The favicon-only increment passed UI checks, build and
browser decoding, without changing JS/CSS. Eight isolated image tests passed
for each deployed increment. Root HTML, JS, CSS and all four WOFF2
fonts matched the built image's hashes; fonts returned `font/woff2`. Real
isolated-browser checks covered conflict recovery, safe command discovery,
native-dialog focus and application disposal/remount behavior.

Headed Helium on the Mac loaded the expected deployed assets, Public Sans and
Bodoni Moda, paper/ink colors, portrait, all 15 project definitions and the Host
rosette. The browser was left on Catalog for the owner. Its named Mac Rex tab is
`misty-river` / `Chad · latest Engraved Note dashboard`; its isolated verification
profile does not change the owner's default browser profile. Screenshots and
proofs remain private.

The favicon reuses the existing portrait as an inline SVG. It needs no new asset
route or separate request. Browser checks verified decoding and recognition.

The subsequent Catalog ledger cutover briefly returned 502 because the launcher
classified an ended runtime pane as busy and refused startup. Recovery inspected
the exact pane and container, closed only that ended pane and started the existing
pinned service through Rex. No forced kill, unit edit or data correction was
needed. Native health, tailnet Catalog reads, all 30 MCP tools and full record
preservation were reverified. A fresh Mac tab rendered all 15 projects and the
favicon without alerts.

Healthy section toolbars are intentionally hidden. Cmd-K exposes only the
selected section's allowlisted actions, including its normal Refresh command.
Discard-draft recovery controls remain visible on alerts and are not palette
commands. Browser regression checks covered all six Refresh commands, exactly
their expected reads, exclusion of enabled confirmation controls and zero
record mutations. Catalog scrolling and keyboard selection were checked at
desktop and narrow widths.

Only the selected, visible, focused section polls, every 30 seconds. Inactive
sections retain drafts and views but remove query watchers. Already-started
bounded reads may finish. Mutations are not cancelled on blur, and automatic
refresh does not unblock uncertain writes. Disposing the mounted application
releases scoped resources; browser termination does not guarantee finalizers.

Private evidence and mode-0600 backups are retained under
`~/.local/state/chad-catalog-deploy-20261207/`. The current service depends on
`refresh-9c6e5d11c21d/chad-desktop-stop.ts` inside that directory; preserve it.
The `chad-desktop-pre-catalog-20261207`,
`chad-desktop-pre-engraved-20261207` and
`chad-desktop-pre-favicon-20261207`,
`chad-desktop-pre-commandbar-20261207` and
`chad-desktop-pre-refresh-20261207` containers remain stopped for rollback.
Backups contain native secrets even with `--no-home`; never publish them.

The live runtime remains in Linux Rex, `NIXBIX` / `Chad · desktop runtime`.
The private dashboard URL remains `https://<desktop-tailnet-name>:9447/`.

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
wrapper state under
`~/.local/state/chad-cloud-runtime-wake-20261220/chad-desktop-start`, explicitly archiving the
matching `stop.json` marker, and then starting the unit.
After a clean stop the old tab stays open on the exited process, and startup
refuses it as busy. Close the block named in `journal.json`, then start the unit; it
opens a new tab.
Do not clear a marker merely to force a retry. To keep Chad off across future
boots, explicitly disable the startup unit as well.

`oracle.service` and `oracle-tunnel.service` are disabled and inactive. Do not start Oracle's responder alongside
Chad or restart unrelated services to fix an account connection.

## Sentry intake and investigations

Chad's own address is <https://chad-alerts.planetaryescape.co.za/alerts/sentry>.
The `ChadNetwork` stack in `cloud/network.run.ts` declares its tunnel and DNS
record; only that path is routed, to `127.0.0.1:4101`. The connector is
`ops/chad-alerts-tunnel.service`, with its token in
`~/.config/chad/credentials/alerts-tunnel-token`. Deploy from `cloud/`:

```sh
nix develop .. -c bunx alchemy deploy network.run.ts --stage prod
```

Sentry's internal integration `Chad` (still with the slug `oracle-67a140`)
has sent here since 2026-12-22. Oracle's address, tunnel and
DNS record were deleted that day.

A plain GET returns 405, an unsigned POST 401, and a signed but empty body 400
`invalid_payload`. Sentry's uptime monitor `7382235` expects the 405.

Sentry gives up on a webhook after about a second, while a save to cloud storage
takes about 1.4. After 200 ms the listener answers `{"admission":"pending"}` and
keeps saving, with retries. A crash in that gap can lose the alert. A save that
finally fails logs `sentry.save-failed`; one that fails within 200 ms still gets 503.

From 30 November to 22 December every Sentry alert was refused, because the link
check did not allow Sentry's `/issues/<id>/events/<event>/` links. Those alerts
exist only in Sentry. When something looks quiet, read the integration's webhook
log in Sentry: it shows the status Chad returned for each delivery.

Each newly saved alert is posted once in `#chad`, through the plugin's `postTo`
setting (`discord:<channel id>`). It runs no model and starts no investigation. A
post that keeps failing logs `sentry.post-failed`; the alert stays saved.

The running container was patched in place with these changes: `daemon.bundle.js` and
the `sentry-alerts` plugin files differ from its image `discord-wake-27a9391`. Any
replacement must be built from `main`, or they are lost. The originals are in
`~/.local/state/chad-sentry-links-20261222`.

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
