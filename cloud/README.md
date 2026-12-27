# Chad cloud backend

This isolated package implements the approved
[cloud backend design](../docs/cloud-backend-spec.md). It does not replace the
running desktop service merely by being installed or tested.

See [native executor setup](../docs/cloud-runtime.md),
[import safety](../docs/cloud-import.md) and
[current verification status](../docs/cloud-backend-progress.md).

## Layout

- `src/worker.ts`: public Worker composition and request lifecycle.
- `src/http/`: REST and MCP translation.
- `src/auth/`: owner, dashboard Access and machine credential verification.
- `src/github/`: read-only pull-request contracts, GitHub adapter and dashboard endpoints.
- `src/workspace/`: tasks, notes and catalog contracts and D1 services.
- `src/execution/`: machine identities, session admission and guarded attempts.
- `src/entities/`: Effect Cluster timer coordination and durable scheduling.
- `src/persistence/`: scoped plugin state, connector resumes and retained imports.
- `src/import/`: read-only export validation and explicit import planning.
- `src/storage/`: the narrow platform-binding seam.
- `migrations/`: generated application SQL, never modified after publication.
- `test/`: real workerd and D1 scenarios.

Contracts and policy depend inward on Effect Schema and service interfaces.
Platform bindings enter at composition or persistence adapters. The desktop
executor uses its own installed Effect runtime; it must not import this package's
runtime into the existing daemon.

This applies the ownership principles from
[`backpine/effect-worker-mono`](https://github.com/backpine/effect-worker-mono/tree/a24ad4dd0df54469f3ff3ec82fb67682d1407f2c)
without restructuring Chad's existing application into a new monorepo. Separate
apps and shared packages are omitted because the compatibility boundary, not
package proliferation, is the present requirement.

## Validation

From the repository root:

```sh
nix develop -c bun install --cwd cloud --frozen-lockfile
nix develop -c bun scripts/check-peers.ts cloud
nix develop -c bun run --cwd cloud check
nix develop -c bun run --cwd cloud test
```

This package keeps its own dependency graph and Bun lockfile. Validate peer
contracts explicitly, because Bun warns rather than failing on incompatible peers.
Use the maintained Cloudflare Vitest plugin, which supersedes
`@cloudflare/vitest-pool-workers`.

Keep this package as a separate install root. Capnp's optional code-generation
peer physically resolves this package's TypeScript 6, including its compiler API.
Hoisting cloud into a shared root with TypeScript 7 would bind the unsupported
version-only TypeScript module instead. Do not widen that peer range or suppress
its validation.

The Alchemy graph owns the dashboard build dependency and asset deployment.
Assets run through Worker authentication before being served. Access certificate
caching retains only bounded public JWKS data between requests, never
request-owned pending promises, tokens or user context.

Browser dashboard access requires a configured Cloudflare Access application
with matching issuer, audience and owner subject. Leaving these settings empty
permits owner bearer-token API clients only; it does not create an unauthenticated
dashboard or put the owner token into browser assets.

Dashboard sections have direct URLs, including `/notes` and `/pull-requests`.
The dashboard no longer has a Catalog section; `/catalog` redirects to Tasks,
and the catalog API, MCP tools and stored data are unchanged. PR URLs preserve
filters, pagination, selected file and diff layout, with details at `/pull-requests/:owner/:repository/:number`.
Reloads and browser Back/Forward restore those views. Unsaved drafts and
non-PR panel filters stay in memory and are not encoded in links.

## Safety

### Pull requests

The dashboard's **Pull requests** section reads open PRs from repositories owned
by the configured GitHub account and its visible organisations, plus upstream
PRs involving that account or requesting its review. Filters cover ownership,
involvement, authorship, review requests, repository and title. Bots are included.

`GITHUB_PULL_REQUESTS_TOKEN` is an optional server-side secret. Without it,
authenticated PR reads return `not_configured`; other routes continue normally.
Provisioning this credential and deploying the feature require owner approval.
Do not copy a desktop CLI/editor token into the Worker implicitly.

The credential needs visibility into the intended repositories and organisations,
read access to pull requests, and access to the displayed commit/check metadata.
GitHub token types differ in cross-owner search and organisation coverage.
Confirm those reads with the selected credential before treating the overview as
complete. Organisation SSO and repository restrictions still apply. No GitHub
write operations are implemented.

`GET /api/pull-requests` and `GET /api/pull-requests/detail` use dashboard/owner
authentication, reject machine access and return private, non-cacheable responses.
GitHub reads have bounded response sizes and timeouts. Overview pages contain
30 PRs; file pages contain up to 100 files. The UI reports GitHub's 1,000-result
search limit, 3,000-file limit and incomplete organisation coverage.

Successful overview pages are retained for 30 seconds and account/organisation
discovery for five minutes in a private named Workers Cache API namespace.
Keys hash the GitHub credential fingerprint and complete overview query. This
shares completed results across isolates in one data centre, not across regions.
The cache is best-effort and platform-evicted; it is not a public HTTP endpoint.
Authentication still runs before every cache read. Only completed values are
retained, without request services or tracing context; concurrent cold requests
do not share in-flight I/O. Cache operations have a one-second deadline, and
storage failures fall back to GitHub without changing a successful read.

The overview's Refresh button sends `Cache-Control: no-cache`, bypassing both
server caches for that read. Errors and interrupted reads are not cached. Detail
reads remain uncached and preserve both revision checks.
PR fetches use the browser's default request cache mode, respecting the server's
`private, no-store` responses without synthesizing a refresh header on every read.

Workers Observability retains invocation logs and native traces at a sampling
rate of 1. PR requests additionally bridge Effect spans into the native trace,
including bounded cache hit/miss/bypass attributes. Query strings are redacted;
custom cache annotations do not include search text, file contents, credentials
or cache keys. Native HTTP spans still identify requested endpoint paths. Native
fetch tracing owns the HTTP boundary rather than duplicating Effect HTTP spans.
The destination remains Cloudflare.

Pierre Trees and Diffs load lazily for changed-file browsing. They use JavaScript
engines under the existing CSP, without enabling WASM or external scripts.
Binary or omitted patches are not fabricated. Comparison revisions are checked
before and after file reads; changes require a refreshed overview.

### Executor-backed projections

The cloud API projects Sentry alerts (`GET /api/sentry`) and Host status (`GET /api/host`) from executor-persisted `PluginStore` records (`sentry-alerts` `sentry/alerts/v2` and `host-status` `host-status/latest/v1`), re-evaluating host freshness against the current server clock. Authenticated reads return `503 not_configured` until an executor has published those records. The local-daemon features remain intact.

### Private recording backup

`src/recordings/` is a separate recording-only API and deployment surface.
`RecordingApi`, `RecordingDatabase` and the private `RecordingOriginals` R2 bucket
are separate from the existing workspace database and pool. Their migration
inventory is `recordings-migrations/`, not the workspace migration directory.
The public workspace Worker only hosts the authenticated phone-approval page
and its server-to-server service binding.

The phone generates its own secret and keeps it in Keychain. Pairing stores only
its hash, requires explicit owner browser approval and limits unapproved requests
by time, count and rate. The approved credential grants recording reads and
uploads, not workspace or execution access. It can revoke itself but cannot
delete cloud originals. Cloud deletion requires a separate owner-only operation.
No existing MCP permission gains recording access.

The approval HTML uses `Referrer-Policy: same-origin` so browser form submissions
retain their Origin for CSRF validation without sending referrers off-site.
`no-referrer` makes navigation-mode form POSTs send `Origin: null`; null and
foreign origins remain rejected rather than bypassing the approval checks.

Uploads stream at most 64 MiB into immutable, checksum-verified R2 objects.
Verified D1 receipts distinguish committed backups from interrupted reservations;
matching retries return the existing receipt, and differing inputs cannot replace
an original. Owner deletion retains a tombstone so retries cannot resurrect it.
The bucket has no public domain or public access.

Cloudflare owns this API's native trace and log export. The recording Worker
samples traces and application/error logs at 10%, with automatic invocation logs
disabled and query strings redacted. Effect operations bridge into that native
tracer without registering another provider. Application errors expose fixed
classifications, never credentials, filenames, audio, transcripts or arbitrary
provider exceptions. Existing workspace telemetry settings remain unchanged.
Recording request paths contain only fixed route segments and validated UUIDs;
device secrets are headers, never URLs. Application error projection does not
claim to rewrite Cloudflare's separately owned platform diagnostics.

The native app keeps its originals after backup and does not upload until the
owner connects it. Text synchronization and native cloud-restore UI are separate,
unimplemented capabilities.

### Live changes

Deployment, source database export/import, account changes and live responder
handover require explicit owner approval. Tests use disposable local bindings,
not the running daemon's database or real model credentials. Do not execute
`deploy` or `dev` against an existing account as an implicit verification step.
