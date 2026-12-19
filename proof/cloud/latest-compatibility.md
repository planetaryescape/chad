# Latest dependency compatibility proof

18 December 2026. No account, authentication, deployment or live-data operations.
Only `proof/cloud/latest-*` files were created. `/tmp/opencode` is root-owned and
not writable, so this uses the explicitly permitted repository proof location.

## Decision and exact mapping

Reject Alchemy/provider beta.88 with Distilled rc.24 overrides. Retain the
matched beta.87 family as an evidenced latest-compatible exception.

| Component                                  | Verified recommendation                          |
| ------------------------------------------ | ------------------------------------------------ |
| `effect` and installed `@effect/*`         | `4.2.1`                                          |
| `clanka`                                   | `0.30.0`                                         |
| `alchemy`                                  | `2.0.0-beta.87`                                  |
| `@alchemy.run/cloudflare`                  | `2.0.0-beta.87`                                  |
| `@alchemy.run/effect-cluster`              | `2.0.0-beta.87`                                  |
| Distilled dependencies                     | beta.87's exact rc.20 graph, no overrides        |
| `unenv`                                    | Root override to `2.0.0-rc.24`                   |
| Root `typescript`                          | `7.0.2`, newest stable supported by tsgo 0.78    |
| Cloud `typescript` dependency              | `6.0.3` for capnp's legacy compiler API          |
| `@effect/tsgo`                             | `0.78.0`                                         |
| `@cloudflare/workers-types`                | `5.20261217.1`                                   |
| `drizzle-orm`                              | `0.45.4`                                         |
| `tsx`, when importing Alchemy through Node | `4.23.16`                                        |
| Root direct `rolldown`                     | `1.2.16`; do not globally override               |
| Vite / tsdown                              | `8.4.4` / `0.23.10`, own nested Rolldown `1.5.1` |

The entity source itself compiled with both TypeScript versions. The
`typescript` runtime module consumed by capnp code generation needs the legacy
API, rather than the version-only module now exported by TypeScript 7.

TypeScript 7.1.2 compiled the source but failed the required tsgo preparation.
The actual error lists supported versions `7.0.2`, `7.1.0-beta`, `7.1.1-rc` and
`7.2.0-dev.20261210.1`. Preparing 7.0.2 succeeded without disabling the patch.

## Why beta.88 plus rc.24 is rejected

Published beta.88 pins Distilled rc.23, whose Effect peer is `~4.1.7`, while
Alchemy requires `~4.2.0`. Rc.24 has a compatible Effect peer but is not
API-equivalent.

The complete rc.24 dependency closure observed in the attempted installation:

```json
{
  "@distilled.cloud/acme": "1.0.0-rc.24",
  "@distilled.cloud/aws": "1.0.0-rc.24",
  "@distilled.cloud/aws4signer": "1.0.0-rc.24",
  "@distilled.cloud/cloudflare": "1.0.0-rc.24",
  "@distilled.cloud/core": "1.0.0-rc.24",
  "@distilled.cloud/iceberg": "1.0.0-rc.24",
  "@distilled.cloud/s3": "1.0.0-rc.24",
  "@distilled.cloud/upload": "1.0.0-rc.24"
}
```

`@alchemy.run/cloudflare-runtime@2.0.0-beta.88` also declares an exact Cloudflare
rc.23 peer. The rejected proof includes a one-line manifest patch to test this
compatibility hypothesis explicitly. That patch is not recommended application
configuration.

After the patch and unenv override, all 47 required installed peer checks
passed. Capnp's installed optional TypeScript peer remained unsupported.
Nevertheless both Bun and Node imports failed: beta.88's
`Workers/BrowserHttpClient` imports
`@distilled.cloud/cloudflare/browser-rendering`, removed in rc.24. The new
export is `browser-run`; this is not a safe manifest-only substitution.

Npm tarball comparison, removing comments and reprinting declarations with
TypeScript before comparison:

| Package    | Common declaration files changed | Export changes       |
| ---------- | -------------------------------- | -------------------- |
| acme       | 2/9                              | none                 |
| aws        | 269/516                          | none                 |
| aws4signer | 1/3                              | none                 |
| cloudflare | 98/143                           | 23 added, 23 removed |
| core       | 5/52                             | none                 |
| iceberg    | 2/9                              | none                 |
| s3         | 8/55                             | none                 |

These are declaration-change counts, not counts of breaking changes. Core also
adds webhook, redaction and timing-safe helpers; AWS adds services. Rc.23 to
rc.24 is not just an Effect version edit.

## Other evidenced compatibility boundaries

- `@cloudflare/unenv-preset@2.16.2` requires exactly unenv rc.24. Bun initially
  selected rc.25 from a permissive range. The auditor rejected this required
  peer mismatch. Rc.24 is the recommended graph's only override.
- Latest `capnp-es@0.0.17` declares optional TypeScript `^5.7.3 || ^6.0.0`.
  A real minimal code generation request failed under TS7 at
  `ts.ScriptTarget.Latest`; the identical request generated `proof.ts` under
  TS6. Widening the peer range would hide a real failure.
- Bare Node cannot strip Alchemy's TypeScript bootstrap inside node_modules.
  `node --import tsx` passed; Bun imports passed directly.

## Evidence

`latest-compatible/verification.json` records successful exits for:

- All installed required peers and present optional peers: 44 required,
  25 present optional, zero failures across 206 installed manifests.
- Copied session/timer/directory entities and infrastructure composition under
  TypeScript 6.0.3 and 7.1.2.
- Bun and Node-with-tsx imports, local Effect and entity construction.
- Real capnp code generation under TypeScript 6.
- The rc.23/rc.24 declaration comparison.

`latest-workspace/peer-audit.json` separately verifies Bun's isolated-workspace
layout in `peer-audit-isolated.json`: root TS7 and cloud TS6, 195 manifests,
44 required checks, 22 present optional checks, zero failures.

The hoisted workspace probe adds current Vite and tsdown plus root direct
Rolldown 1.2.16. Its physical resolution audit confirms Alchemy binds root
1.2.16 while Vite, tsdown and its declaration plugin bind nested 1.5.1.
All 45 required peer checks pass. However, simply declaring cloud TS6 does not
fix capnp's optional peer under hoisting: capnp physically binds root TS7.
The standalone and isolated results must not be presented as proof that this
optional peer is valid in the hoisted layout.

An experimental manifest-only capnp dependency patch did not change Bun's
resolution graph and was removed. A fresh-lock `capnp-es>typescript` override
also did not fix the optional peer under Bun 1.4.5: it still physically binds
root TS7. Do not copy that attempted override as a solution. The fully green
capnp result is the separate TS6 tooling boundary, not the hoisted graph.
Every audit found only Effect 4.2.1.

All installs used Bun in named Rex terminals. No compiler/runtime source was
symlinked back into the application. `cloud-src` is an independent copy in each
proof. Downloaded comparison artifacts are stored under
`latest-proof/node_modules/.proof-artifacts`.

To repeat: refresh the copied cloud source, Bun install in `latest-compatible`,
then run its `verify.ts` with Bun. The workspace-layout proof has its own Bun
manifest and lockfile.

This proves resolution, peer declarations, compilation, imports and local code
generation. It does not replace D1, Cluster mailbox, alarm, process-restart or
deployment tests.
