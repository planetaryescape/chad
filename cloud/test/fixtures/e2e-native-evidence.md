# Native executor acceptance boundaries

Run from the repository root:

```sh
nix develop -c bun run --cwd cloud test --project node test/e2e-executor.test.ts
```

The private pool uses the actual `Infrastructure.makePool` graph, real pool
provider metadata, and Alchemy's generated Effect Worker and Durable Object
bridges. Public Worker and pool share migrated, persisted local D1 storage.
There is no fixture pool, copied dispatch handler, or live deployment.

The `native-timers` subprocess uses real Executor authority, WireClient,
CloudState, Clanka, LocalSessionLive, Plugins.make, PluginKV, and one shared
ActiveExecution service. Its plugin tool exercises active execution timer
authorization. A real machine-incarnation replacement exercises rejection
without background fallback.

Official `effect/chat` `ChatTest.layer` is the only external chat-platform
fixture. Its thread is created before import; that exact ID becomes the source
thread. LocalSessionLive prepares the imported turn against this adapter and
the actual cloud-backed inverse mapping. No Discord credential is used.
A deterministic LanguageModel service drives the real Clanka tool loop without
a model account. No SessionFactory, executor authority, or pool is substituted.

The separate oversized-history crash scenario supplies TurnExecutor behavior
to isolate transport, history codec, checkpoint recovery, and reconciliation.
It does not stand in for the real native composition above.

Two machines sharing plugin and timer names prove physical timer isolation.
They do not assert independent global cron stores: cron definitions remain
workspace-shared with an explicit target machine.

The `native-cron` scenario imports a shared recurring job and its real timer,
assigned to executor B, through the approval API. Gateway A owns both configured
connections. C1 is the native background hint, while only C2 has an imported
source mapping. The bundled cron plugin and root `CronKV` read `Jobs.Persistence`;
root `Timers` queues through `/api/timers/resolve`. Gateway current-session reads
and executor reads must return the same C2 session, and C1 must remain empty.

Its deterministic model launches a real background bash process through the
native tool executor. Task-state writes use the actual `Wire.taskState` HTTP
client. The scenario checks persisted tasks, revision and producer incarnation.
Reset receipts come from gateway A ingestion. Executor B uses the actual
`ResetControl` poller, `Reset.make`, shared native `SessionControl`, and real
plugin lifecycle hooks. The assertions cover active `afterTurn` ordering, idle
process closure, ended-session task-write refusal, hook deduplication and no
additional model turn during reset.
The same reset handler also serves authoritative successor snapshot preparation.
`Plugins.afterTurn` queues hooks asynchronously, so the assertion orders actual
hook notifications, not the executor-pass acknowledgement: `after-end` must
precede `reset`.

On 19 December the original three production scenarios passed before the
extension, in 78.72 seconds, in
`~/.cache/chad-production-native-baseline-20261219.log`.
After the fixture changes, the same three passed again in 68.12 seconds in
`~/.cache/chad-production-original-three-20261219.log`.
The initial Cron/reset run reached real native Cron execution and persisted
background-task evidence, but failed process closure because reset inbox reads
returned 503: the generated migrations did not yet contain
`connection_reset_pages`. This incomplete run is recorded in
`~/.cache/chad-production-cron-reset-10.log`; it is not a passing reset proof.
Migration `0007_petite_meteorite.sql` resolves that missing table.
The complete Cron/reset scenario subsequently passed in 12.39 seconds in
`~/.cache/chad-production-hook-order-3-20261219.log`.
The final unfiltered production-generated-pool run passed all four scenarios
in 76.98 seconds, including Cron/reset in 10.228 seconds:
`~/.cache/chad-production-four-final-20261219.log`.
There is no fixture-created table, fixture authority, binding clear, or
admission fallback.

The first live deployment revealed that the former `ApplicationDatabase` binding
contribution became JSON rather than a native D1 binding. Pool synthesis now
checks the actual `d1` binding contribution and its source database identity,
not merely the presence of a database resource in arbitrary binding data.
It also requires the private pool's public hostname and previews to be disabled.

Typechecks and pure synthesis are not runtime acceptance. Only a completed
production-generated-pool scenario establishes its asserted runtime behavior.
