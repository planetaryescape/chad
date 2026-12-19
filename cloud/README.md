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

## Safety

Deployment, source database export/import, account changes and live responder
handover require explicit owner approval. Tests use disposable local bindings,
not the running daemon's database or real model credentials. Do not execute
`deploy` or `dev` against an existing account as an implicit verification step.
