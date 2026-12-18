# Cloud compatibility proof

This fixture checks Chad against released Effect 4.2.0 and Alchemy
2.0.0-beta.87 without replacing the checkout's vendored dependencies or running
against live data.

Run from the repository root in a named, visible terminal:

```sh
nix develop -c node scripts/cloud-compatibility.ts
```

The runner creates a private development checkout under
`~/.cache/chad/cloud-compatibility/`, installs a strict-peer Effect 4.2.0
dependency graph, builds Chad, type-checks it and runs the existing non-image
tests and the released process-handle redaction regression. It then creates a
separate provider fixture, installs matching Alchemy providers and checks the
cloud entity against their actual types.

Run just the provider proof with:

```sh
nix develop -c node scripts/cloud-provider-compatibility.ts
```

Beta.88 was rejected: its pinned Distilled rc.23 dependencies require Effect
~4.1.7 while the provider requires ~4.2.0. Beta.87's declared peer ranges permit
Effect 4.2.0. The proof pins its SQL drivers to the same Effect release instead
of allowing newer transitive drivers to raise the minimum Effect version.

The provider fixture uses TypeScript 6.0.3 because Alchemy's `capnp-es`
dependency does not declare TypeScript 7 support. It pins `unenv` to
2.0.0-rc.24, satisfying the provider's declared range and the Cloudflare preset's
exact peer. Peer checking stays strict. Chad keeps its TypeScript 7 compiler;
the provider proof runs in a separate dependency graph and process.

The provider supplies `InstanceStorage` at runtime but its beta.87
`InstanceServices` type omits it. The entity explicitly checks the optional
service and refuses to start without it. There is no memory fallback or type
assertion.

Dependency lifecycle scripts are disabled in the fixture. The compiler is
invoked directly; this proof does not approve or execute workerd's native
installation script.

The entity's persisted RPC has Chad's existing primary-key and `DeliverAt`
shape. Its counter uses per-instance durable storage rather than a `Ref`.
Importing the pool checks module compatibility without launching a stack.

The proof does not deploy, read credentials, connect Discord, call real models
or touch Chad's live volume. It does not yet prove workerd restart, mailbox
deduplication or alarm delivery. Those require the Cloudflare runtime scenarios
in the [approved spec](../../docs/cloud-backend-spec.md).
