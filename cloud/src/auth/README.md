# Dedicated client authentication contract

Production status: the owner-approved database-only release applied `0009_client_credentials` on 28 December 2026. Runtime authentication and the expanded MCP surface remain implemented locally and are not deployed. The latest full cloud check passed typecheck, lint and format, and the focused six-file suite passed 13 tests. No Amp client credential or separate Amp Access identity has been issued. Executor egress isolation is implemented locally only and remains blocked on live verification.

## Contract

- `ClientCredentials.ts` defines `ClientId`, `ClientGrant`, `ClientCredentialRecord`, `ClientPrincipal`, `ClientCredentialStore` with its input and metadata schemas, the read-only `ClientCredentials` service and `ClientAuthentication`.
- `ClientCredentialsD1.ts` provides the D1-backed `ClientCredentialStoreLive` and `ClientCredentialsLive`. `schema.ts` declares the additive `client_credentials` table and its migration is `0009_client_credentials.sql`.
- Grants are capability bundles: `Workspace`, `Executor` bound to explicit machine IDs, and `Admin` bound to explicit machine IDs. They are independent: one bundle never implies another.
- A record stores only the credential hash, current grants, `revoked` and `expiresAt`. The verifier reads the record on every request, rejects an unknown client, a revoked record, an expired record (`now >= expiresAt`) or a hash mismatch as `unauthenticated`, and exposes only the client ID and grants in the principal.
- Adding a capability to an existing bundle happens in code. A caller checks the bundle through `allows` in `ClientAuthorization.ts`, not a stored tool name or per-tool approval list. Existing clients with that bundle receive the capability without changing the credential.
- `ClientPrincipal` is intentionally separate from `Owner`, `Dashboard` and `Machine` in `Authentication.ts`. Those legacy authenticators reject a client ID rather than treating it as another identity.
- Verification runs per request. Revocation and expiry stop future authentication, not work already admitted or running. Execution admission currently records no client provenance, so a client credential must not be described as cancelling accepted work.

## Transport and lifecycle

`auth/Http.ts` parses `x-chad-client-id` alongside the bearer. `ClientAccess.ts` verifies that pair and returns a Client principal. A client-plus-machine identity is rejected. A supplementary `cf-access-jwt-assertion` is permitted as edge context, but never rescues an invalid client or converts it to an owner.

Owner bearer authentication alone authorizes the POST lifecycle endpoints under `/api/clients/`: `issue`, `list`, `update`, `rotate`, and `revoke`. Client, dashboard and machine identities cannot manage these credentials. Issue and rotate return a credential once over the owner HTTP provisioning surface, never through MCP. Other responses contain metadata only. Updates, rotation and revocation require the latest credential revision.

Do not reuse `execution_machines`, whose rows mean native workers. Do not cache credential verification without preserving per-request revocation checks.

## Capability and MCP map

| Bundle                  | User-facing operations                                                                                                                                              |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workspace               | Todos, notes, catalog, metadata, memory reads and queued actions, note memory sync, activity, host/Sentry projections, pull-request reads                           |
| Executor, machine-bound | Session creation, reads, admission, control, cancellation, reassignment, reset and stopped-attempt resolution; cron schedule lifecycle; interactive timer lifecycle |
| Admin, machine-bound    | Machine metadata and revocation, connection policy, status, plugin removal, timer purge and connection removal                                                      |

Workspace records use a singleton schema, not per-workspace tenant isolation. Machine-bound grants constrain executor/admin targets, not the entire workspace dataset.

MCP tools carry `McpToolPolicy` annotations for their bundle and human-only visibility. Unannotated tools fail closed. Each handler also checks the capability at call time; discovery is not authorization. Future tools in an existing bundle need their annotation and authoritative capability check, not a new credential or stored tool-name approval.

Owners can discover all implemented human groups. Clients discover granted groups. An execution-scoped Machine retains only the original workspace tools. Dashboard identities cannot use MCP, including with an allowed Origin.

Client session authorization must remain valid at the mutation authority, not only at a preceding HTTP or MCP read. Admission and session mutations carry a server-derived expected machine through the authority and pool RPC schemas. D1 commits check that machine atomically with revision guards. Real D1 and pool RPC regressions verify rejection after reassignment, including guarded replays.

The old cron/timer HTTP actor conversion explicitly rejects Clients instead of treating non-Machine identities as owners. Client schedule and timer MCP tools perform explicit machine-bound authorization through the authoritative stores and timer entities.

## Separate protocols and remaining coverage

These bundles do not authorize native machine connect/heartbeat/capabilities, execution claim/checkpoint/complete/reconcile/snapshot/events, task-state reporting, plugin turns/commands, persistence chunk protocols, or timer dispatch. `session_resolve_stopped` is the human control path, not native predecessor reconciliation.

Secure provisioning remains separate from model-visible MCP: owner and machine credential issuance, client issue/rotation, OAuth, secret delivery, phone pairing and binary recording transfers.

Recording metadata/device lifecycle, import status/planning, and persistence notice/archive lifecycle are not covered by this MCP expansion. Import stage/activation/release and prepared native transfers retain their existing owner authorization and handover approvals. Machine-bound Admin is not an implicit grant to global credential administration or live data migration. Do not describe the implemented bundles as full parity for these separate surfaces.

## Deployment boundary

Cloudflare Access currently protects the entire public Worker through application `Moor chad gateway only`, using a Worker destination and a service-token policy. The approved activation is a separate Amp service identity on that existing application, preserving the private gateway policy. This is not a public bypass and does not itself authorize Chad operations.

`cloud/alchemy.client.run.ts` produces a scoped read-only plan that selects exactly three updates: `PublicApi`, `ChadCloudPool` and `DashboardBuild`. It contains no database, migration, recording, create, delete or replacement action. The plan remains pending apply.

`scripts/inspect-chad-access.ts` reports only application/destination metadata, policy rule kinds and Worker binding names/types. Live inspection found no Cloudflare API credential binding; the account ID binding is metadata, not a credential.

Read-only inspection of the actual `nix-desktop` executor found a rootless, nonprivileged container, its own data volume, read-only process metrics and a read-only Claude credential mount. No host home, deployment checkout, Cloudflare credential path or host-control socket was mounted. Credential-store names contained no Cloudflare deployment key. Two `.wrangler/deploy/config.json` files were validated as build-path metadata without revealing their values.

Runtime OAuth catalog evidence from the container used the existing official `McpOAuth.make({ data: "/data" })` SDK. It reported `signedIn: true`, `needsLogin: false` and `connected: true`; the configured `https://executor.sh/guide-fari/mcp` exposed six generic tools. A read-only catalog search for `cloudflare` returned empty `items`, `namespaces` and `unavailableApps` with `remaining: 0`. This records the absence of a Cloudflare catalog capability now, not a permanent restriction on future app linking.

Browse status reported relay `false` and zero agents. The only paired browser was Chromium matching the container hostname; no Mac Ardia browser was present. Asphodel at `127.0.0.1:7720` is a host bridge in the container network namespace using a fixed host Unix socket. A container restart creates a new network namespace and must reattach the bridge; it is not an arbitrary proxy.

Host Rex has no ordinary TCP listener, but its embedded Tailscale endpoint is reachable from the executor. A zero-effect live check completed the WebSocket handshake and called only `server.whoami`: Rex admitted the container as the host's `nixos-desktop` Tailscale identity and OS account `guidefari`. The private Unix-socket mounts and absence of Cloudflare keys do not close that host-control path.

Privileged activation remains blocked until live verification denies host control and preserves the required services. The owner approved executor egress isolation preserving data, machine identity, model credentials and required service connections, with an active-work check before any interruption. Local isolation implementation is not live proof. Do not set `CHAD_AMP_ISOLATION_VERIFIED=true` from metadata or before proving the denied host-control path and preserved required services.

The host's Tailscale HTTPS gateway also retains an OpenCode server route. Allowing all traffic to that gateway would not be a sufficient isolation policy. Required Chad/private-service connectivity needs a narrowly reviewed path that does not reopen host control. Rex access and global tailnet policy are outside the approved hardening scope.

The provisioning helper requires numeric nonsecret `CHAD_AMP_BROWSER_TAB` configuration with no fallback. Its `--apply` path additionally requires `CHAD_AMP_ISOLATION_VERIFIED=true` only after the live denial and required-service checks pass. Do not record a currently active browser or invent an activation command.

These inspections do not claim protection against kernel/runtime escape, arbitrary uninspected data or a source audit of Rex's closed-source server. Keep Cloudflare account credentials outside the executor volume and preserve socket/admission boundaries. Legitimate Chad, Claude and model runtime credentials are not Cloudflare account credentials and were not removed.
