# Cloud backend implementation progress

Design: [approved cloud backend spec](./cloud-backend-spec.md).
Status: compatibility/platform slice in progress; no cloud deployment or live
data handover.

## 18 December 2026: isolated Effect compatibility

The owner approved implementation after the Plannotator review and the Asphodel
scope discussion. Chad-side memory ingestion/cache state is included; moving
the separate Asphodel backend is deferred.

Added `scripts/cloud-compatibility.ts` to build an isolated development copy
without changing the checkout's dependency installation or live volume.

Verified against released Effect 4.2.0:

- Strict-peer package installation.
- Production package build.
- Full TypeScript check.
- All 226 tests across 98 files in the existing non-image suite.

That successful run used
`~/.cache/chad/cloud-compatibility/effect-4.2.0-57CWGy/`.
The retained local log is
`~/chad-cloud-compatibility-20261218-4.log`.

Two adaptations were required:

- `Skills.parse` now handles the released YAML parser's `Result`, retaining the
  vendored parser's behavior until the actual dependency cutover.
- The session process wrapper preserves additional process-handle fields and
  redacts errors from the new `exitStatus` operation.

The first fixture omitted deployment assets, causing four fixture setup
failures; the runner now includes them. Earlier missing-build and skill-parser
failures are not counted as passing runs.

Added `proof/cloud/` for actual Alchemy entity/pool type compatibility.

## 18 December 2026: supported provider graph

Rejected Alchemy beta.88 rather than weakening peer validation: its pinned
Distilled rc.23 dependencies require Effect ~4.1.7 while its own peer requires
~4.2.0. Its transitive runtime also revealed TypeScript and `unenv` peer gaps.

The supported isolated provider proof selects:

- Alchemy, Cloudflare and Effect Cluster provider: 2.0.0-beta.87.
- Effect, Node/Bun platform packages and SQL drivers: 4.2.0.
- TypeScript: 6.0.3, separate from Chad's TypeScript 7 compiler.
- `unenv`: 2.0.0-rc.24, satisfying the preset's exact peer.
- `tsx`: 4.23.16, loading Alchemy's TypeScript bootstrap on Node.

Verified strict-peer installation, entity/pool type-check and a Node import
without invoking deployment. The provider fixture was
`~/.cache/chad/cloud-compatibility/alchemy-beta.87-l6j3gX/`;
the exact generated fixture path is retained in
`~/chad-cloud-provider-20261218-3.log`.

Beta.87 supplies instance storage at runtime but omits it from the entity
constructor's admitted service type. The proof uses an explicit optional-service
check and rejects an unsupported runtime, with no type assertion or in-memory
fallback. Native dependency build scripts remain disabled; this is not a
workerd execution proof.

The additional released-process exit-status regression passes separately from
the 226-test suite. Against Chad's current vendored dependencies, the affected
skills, seeding, spawner and one-off redaction scenarios pass: eight tests across
four files.

The current checkout builds and type-checks, and lint passes. The repository's
full `check` command stops at pre-existing formatting issues in `DESIGN.md` and
two `.impeccable/questions/` JSON files. Those unrelated files were not changed.
All changed files pass targeted formatting checks.

## 18 December 2026: combined proof and regression fence

The final combined runner passed the build/type-check, all 226 existing tests,
the separate exit-status regression and the provider's strict install,
type-check and Node import in one invocation.

- Core fixture: `~/.cache/chad/cloud-compatibility/effect-4.2.0-0MtFHx/`.
- Provider fixture: `~/.cache/chad/cloud-compatibility/alchemy-beta.87-WJdFyo/`.
- Combined log: `~/chad-cloud-compatibility-20261218-final.log`.

The exit-status regression was independently checked against a deliberately
unredacted handle in an isolated fixture. It failed on the exposed synthetic
one-off value. Restoring only that temporary mutation makes it pass again.
The red/green logs are `~/chad-cloud-redaction-red-20261218.log` and
`~/chad-cloud-redaction-green-20261218.log`. No live data or credentials were used.

Not yet verified: workerd restart, persisted-message deduplication, delayed
delivery, timer storage/mailbox recovery, cloud authentication, data conversion,
or live application behavior with the released dependencies. Image tests have
not run. The source checkout's vendored dependency catalog is unchanged.
