# Cloud package

Follow the repository's root guidance. This package is a separate dependency
boundary with its own Bun lockfile and compiler constraints. Published Effect
packages use the same released version as the daemon, but infrastructure and
runtime dependencies must be verified independently.

See [README.md](./README.md) for the adopted layout and inward dependency
direction. Start with domain schemas, service contracts, persistence adapters,
then Worker and infrastructure composition. Raw D1 bindings stay in storage
adapters and composition.

Run runtime-binding scenarios under the installed Cloudflare Vitest plugin.
Typechecking alone is not evidence for D1 atomicity, persisted mailboxes, alarms
or restart recovery. Never change published migrations in place.

The public Worker and its import adapters must share pool-backed Sessions.
Effect memoizes layers by identity, so do not provide one PluginTurns layer
with both local and pool-backed Sessions in the same build graph.

Do not deploy, import data, rotate credentials or hand over the live responder
without explicit owner approval.
